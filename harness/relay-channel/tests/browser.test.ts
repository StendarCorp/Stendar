import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished, type TestContext } from 'vitest';
import { requireLane } from '../../../tests/applicability.js';
import {
  browserPath,
  chromeStartupPhases,
  noBrowser,
  openChromePage as openSharedChromePage,
  textField,
  type ChromePage,
} from '../../../tests/chrome.js';
import { createPairingResponder, StaticKey } from '../src/index.js';
import { matching } from '../../../tests/matchers.js';
import { trackTestPhases } from '../../../tests/test-phases.js';

const distDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const insecureHost = 'relay-channel.test';

const hex = (value: Uint8Array): string =>
  Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');

const bytes = (value: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(value.match(/../gu) ?? [], (pair) => Number.parseInt(pair, 16));

const serveBuiltPackage = async (server: Server): Promise<number> => {
  server.on('request', (request, response) => {
    const name = (request.url ?? '').slice(1);
    if (name === '') {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('<!doctype html><title>relay channel</title>');
      return;
    }
    if (/^[a-z0-9-]+\.js$/u.test(name) && existsSync(join(distDirectory, name))) {
      response.writeHead(200, { 'content-type': 'text/javascript' });
      response.end(readFileSync(join(distDirectory, name)));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the server has no port');
  return address.port;
};

const openChromePage = async (
  context: TestContext,
): Promise<{
  readonly page: ChromePage;
  readonly origin: string;
  readonly insecureOrigin: string;
}> => {
  const { mark } = trackTestPhases(context, Object.values(chromeStartupPhases));
  const server = createServer();
  onTestFinished(() => {
    server.close();
  });
  const port = await serveBuiltPackage(server);
  return {
    page: await openSharedChromePage({
      profilePrefix: 'stendar-relay-channel-browser-',
      resolvedHosts: [insecureHost],
      onStartupPhase: mark,
    }),
    origin: `http://127.0.0.1:${String(port)}`,
    insecureOrigin: `http://${insecureHost}:${String(port)}`,
  };
};

const phoneStart = (options: { readonly pairingSecret: string; readonly responderKey: string }) => `
(async () => {
  const channel = await import('/index.js');
  const hex = (value) => Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const bytes = (value) => Uint8Array.from(value.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));
  const key = await channel.StaticKey.generate();
  const started = await channel.initiatePairingHandshake({
    pairingSecret: bytes(${JSON.stringify(options.pairingSecret)}),
    staticKey: key,
    responderKey: channel.x25519PublicKey(bytes(${JSON.stringify(options.responderKey)})),
  });
  globalThis.phone = { hex, bytes, started };
  return { frame: hex(started.frame), publicKey: hex(key.publicKey) };
})()`;

const phoneReadResponse = (frame: string) => `
(async () => {
  const { hex, bytes, started } = globalThis.phone;
  const established = await started.readResponse(bytes(${JSON.stringify(frame)}));
  if (established.kind !== 'established') return { kind: established.kind, reason: established.reason };
  globalThis.phone.session = established.session;
  const sealed = await established.session.seal(new TextEncoder().encode('approve 41'));
  return { kind: established.kind, frame: hex(established.frame), transport: hex(sealed.frame) };
})()`;

const phoneOpen = (frame: string) => `
(async () => {
  const opened = await globalThis.phone.session.open(globalThis.phone.bytes(${JSON.stringify(frame)}));
  return opened.kind === 'opened' ? { kind: opened.kind, text: new TextDecoder().decode(opened.plaintext) } : opened;
})()`;

const pairPageWithDaemon = async (page: ChromePage) => {
  const daemonKey = await StaticKey.generate();
  const pairingSecret = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const started = await page.evaluate(
    phoneStart({ pairingSecret: hex(pairingSecret), responderKey: hex(daemonKey.publicKey) }),
  );
  const responded = await createPairingResponder({
    pairingSecret,
    staticKey: daemonKey,
  }).readInitiation(bytes(textField(started, 'frame')));
  if (responded.kind !== 'awaiting-completion') throw new Error(responded.reason);
  const phoneSide = await page.evaluate(phoneReadResponse(hex(responded.frame)));
  const candidate = await responded.readCompletion(bytes(textField(phoneSide, 'frame')));
  if (candidate.kind !== 'pairing-candidate') throw new Error(candidate.reason);
  return { started, phoneSide, candidate };
};

describe('the relay channel in headless Chrome', () => {
  it('generates a phone page static key whose private key the page cannot export', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const { page, origin } = await openChromePage(context);
    await page.navigate(`${origin}/`);

    const key = await page.evaluate(`
(async () => {
  const channel = await import('/index.js');
  const key = await channel.StaticKey.generate();
  const exported = await crypto.subtle.exportKey('pkcs8', key.privateKey).then(() => 'exported', (error) => error.name);
  return { extractable: key.privateKey.extractable, exported };
})()`);

    expect(key).toEqual({ extractable: false, exported: 'InvalidAccessError' });
  });

  it('pairs a phone page with a daemon in Node, which takes the page static key', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const { page, origin } = await openChromePage(context);
    await page.navigate(`${origin}/`);

    const { started, candidate } = await pairPageWithDaemon(page);

    expect(hex(candidate.initiatorKey)).toBe(textField(started, 'publicKey'));
  });

  it('opens on a daemon in Node the frame a paired phone page sealed, and on the page the frame the daemon sealed', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const { page, origin } = await openChromePage(context);
    await page.navigate(`${origin}/`);
    const { phoneSide, candidate } = await pairPageWithDaemon(page);
    const session = candidate.session();

    const opened = await session.open(bytes(textField(phoneSide, 'transport')));
    const reply = await session.seal(new TextEncoder().encode('proposal 43'));
    if (reply.kind !== 'sealed') throw new Error(reply.reason);

    expect(opened.kind === 'opened' ? new TextDecoder().decode(opened.plaintext) : opened).toBe(
      'approve 41',
    );
    expect(await page.evaluate(phoneOpen(hex(reply.frame)))).toEqual({
      kind: 'opened',
      text: 'proposal 43',
    });
  });

  it('refuses to make a key on a page outside a secure context with an error that says WebCrypto needs one', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const { page, insecureOrigin } = await openChromePage(context);
    await page.navigate(`${insecureOrigin}/`);

    const refusal = await page.evaluate(`
(async () => {
  const channel = await import('/index.js');
  return channel.StaticKey.generate().then(() => ({ secure: isSecureContext }), (error) => ({ secure: isSecureContext, name: error.name, message: error.message }));
})()`);

    expect(refusal).toMatchObject({
      secure: false,
      message: matching.stringContaining('secure context'),
    });
  });
});
