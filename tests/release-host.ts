import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { connect, createServer as createTcpServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import { mintFakeCoinbaseTls } from '../tooling/verify-stendar/src/fake-coinbase/tls.ts';

export const listening = async (server: Server): Promise<number> => {
  onTestFinished(() => void server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture address');
  return address.port;
};

const relay = (client: Socket, port: number, answer: string | Buffer): void => {
  const upstream = connect(port, '127.0.0.1', () => {
    client.write(answer);
    client.pipe(upstream).pipe(client);
  });
  const close = () => {
    client.destroy();
    upstream.destroy();
  };
  client.on('error', close).on('close', close);
  upstream.on('error', close);
};

export async function hostIdentity(name: string) {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-release-host-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const { caCertificatePath, certificatePath, privateKeyPath } = await mintFakeCoinbaseTls({
    directory,
    hosts: [name, 'localhost'],
  });
  return {
    certificate: caCertificatePath,
    tls: { key: readFileSync(privateKeyPath), cert: readFileSync(certificatePath) },
  };
}

export async function releaseHost(name: string, release: string | Buffer) {
  const { certificate, tls } = await hostIdentity(name);
  const port = await listening(
    createSecureServer(tls, (_request, response) => {
      response.end(release);
    }),
  );

  const httpProxy = async (refusals: readonly number[] = []) => {
    const asked: string[] = [];
    const proxy = createServer();
    proxy.on('connect', (request, client: Socket) => {
      const refusal = refusals[asked.length];
      asked.push(String(request.url));
      if (refusal === undefined) relay(client, port, 'HTTP/1.1 200 OK\r\n\r\n');
      else client.end(`HTTP/1.1 ${refusal} Refused\r\n\r\n`);
    });
    return { asked, address: `localhost:${await listening(proxy)}` };
  };

  const socksProxy = async () => {
    const asked: string[] = [];
    const proxy = createTcpServer((client) => {
      client.once('data', () => {
        client.write(Buffer.from([5, 0]));
        client.once('data', (request: Buffer) => {
          const host = request.subarray(5, -2).toString();
          asked.push(`${host}:${request.readUInt16BE(request.length - 2)}`);
          relay(client, port, Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        });
      });
    });
    return { asked, address: `localhost:${await listening(proxy)}` };
  };

  return {
    certificate,
    localUrl: `https://localhost:${port}/release`,
    httpProxy,
    socksProxy,
  };
}

export const noProxies: NodeJS.ProcessEnv = Object.fromEntries(
  ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'].flatMap((name) => [
    [name, ''],
    [name.toUpperCase(), ''],
  ]),
);
