import { createServer, type Socket, type Server } from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { composedLivenessTimeoutMs, readComposedLiveness } from '../src/composed-client.js';
import { prepareScratchLayout } from '../src/scenario-support.js';

const certificatePem = `-----BEGIN CERTIFICATE-----
MIIBnTCCAUOgAwIBAgIUWGmBLKHdV0Q90Wx6M8mACipoi0QwCgYIKoZIzj0EAwIw
JDEiMCAGA1UEAwwZU3RlbmRhciBUZXN0IEluc3RhbGxhdGlvbjAeFw0yNjA5MjEw
NjE5MTZaFw0yNjA5MjIwNjE5MTZaMCQxIjAgBgNVBAMMGVN0ZW5kYXIgVGVzdCBJ
bnN0YWxsYXRpb24wWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAQ4l6FV9kyocfC0
NpEmNNuPAtuZQ/3cLXHE3oWjrlGIPhvZW2iQq6mTlHwbcrrlt3OLwORcS+abv9pc
MVfzBiLzo1MwUTAdBgNVHQ4EFgQUEyDtoJG8n7lLaeeau+zl+uanYSswHwYDVR0j
BBgwFoAUEyDtoJG8n7lLaeeau+zl+uanYSswDwYDVR0TAQH/BAUwAwEB/zAKBggq
hkjOPQQDAgNIADBFAiBYUyaI5hOAMUSDniArji0XbUSyyKze7oO8TGbrLxSFPwIh
AJRl3eUmYuWHy6ejS0iDyOZxpMFhtX2+k2YK7VYXl+C6
-----END CERTIFICATE-----
`;
const certificatePublicKeyFingerprint =
  'ff52d13a80f23bc223488b556e24ded26eff962cb39bcf1fa6ae04a7e9c652b8';

const dirs: string[] = [];
const servers: Server[] = [];
const accepted: Socket[] = [];

afterEach(async () => {
  for (const socket of accepted.splice(0)) socket.destroy();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  for (const directory of dirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

async function hangingComposedEndpoint(): Promise<{
  readonly scratchRoot: string;
  readonly openConnections: { current: number };
}> {
  const scratchRoot = mkdtempSync(join(tmpdir(), 'verify-stendar-composed-'));
  dirs.push(scratchRoot);
  prepareScratchLayout(scratchRoot);
  const ipcDirectory = join(scratchRoot, 'state', 'ipc');
  mkdirSync(ipcDirectory, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(scratchRoot, 'config', 'installation-trust.json'),
    JSON.stringify({
      certificatePem,
      generation: 1,
      publicKeyFingerprint: certificatePublicKeyFingerprint,
    }),
    { mode: 0o600 },
  );
  const openConnections = { current: 0 };
  const server = createServer((socket) => {
    accepted.push(socket);
    openConnections.current += 1;
    socket.on('close', () => {
      openConnections.current -= 1;
    });
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(join(ipcDirectory, 'runtime.sock'), () => resolve());
  });
  return { scratchRoot, openConnections };
}

async function waitForAccept(openConnections: { current: number }, started: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const wait = (): void => {
      if (openConnections.current > 0) {
        resolve();
        return;
      }
      if (Date.now() - started > 2_000) {
        reject(new Error('hanging socket did not accept the liveness probe'));
        return;
      }
      setTimeout(wait, 10);
    };
    wait();
  });
}

const abortOnlyTimeoutMs = 60_000;

describe('composed liveness probes', () => {
  it('returns undefined from composed liveness when the abort signal fires while the TLS probe is hung', async () => {
    const { scratchRoot, openConnections } = await hangingComposedEndpoint();
    const controller = new AbortController();
    const started = Date.now();
    const pending = readComposedLiveness(scratchRoot, controller.signal, abortOnlyTimeoutMs);
    await waitForAccept(openConnections, started);
    controller.abort();
    await expect(pending).resolves.toBeUndefined();
  }, 3_000);

  it('returns undefined from composed liveness when a hung TLS probe exceeds the health probe timeout', async () => {
    const { scratchRoot, openConnections } = await hangingComposedEndpoint();
    const started = Date.now();
    const pending = readComposedLiveness(scratchRoot, new AbortController().signal);
    await waitForAccept(openConnections, started);
    await expect(pending).resolves.toBeUndefined();
    expect(Date.now() - started).toBeGreaterThanOrEqual(composedLivenessTimeoutMs / 2);
  }, 3_000);
});
