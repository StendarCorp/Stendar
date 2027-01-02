import { createECDH, createPublicKey, randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConsoleLogger } from '@stendar/core';
import {
  pairingLink,
  parsePairingLink,
  type DecisionMaterial,
} from '@stendar/paired-phone-protocol';
import { PAGE_CONTENT_SECURITY_POLICY } from '@stendar/relay';
import { RELAY_PATH, createRelayToken, hashRelayToken } from '@stendar/relay-protocol';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { requireLane } from '../../../tests/applicability.js';
import { browserPath, noBrowser, openChromePage, type ChromePage } from '../../../tests/chrome.js';
import { startRelayEdgeFixture } from '../../../tooling/verify-stendar/src/relay-edge-fixture.js';
import {
  SHOWN_CODE,
  closeTestStendars,
  startTestStendar,
  type PairingAttempt,
  type TestStendar,
} from './test-stendar.js';
import { matching } from '../../../tests/matchers.js';

const pageDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'page');
const legalLinks = ['https://stendar.com/legal/privacy', 'https://stendar.com/legal/terms'];
const revokeCommand = 'stendar relay devices revoke';

const actionId = `act_${'4b'.repeat(16)}`;
const material: DecisionMaterial = {
  revision: 'decision-material.v1',
  effectType: 'exchange',
  title: 'Buy 0.01 BTC with USD',
  lines: [
    { label: 'Side', value: 'buy', disclosureClass: 'terms' },
    { label: 'Venue account', value: 'coinbase main', disclosureClass: 'identifier' },
  ],
  consequences: 'Spends up to 1,040 USD.',
  feeExplanation: 'Coinbase charges up to 6 USD.',
  expiresAt: '2026-11-24T10:00:00.000Z',
};
const hostileActionId = `act_${'7e'.repeat(16)}`;
const hostileMaterial: DecisionMaterial = {
  revision: 'decision-material.v1',
  effectType: 'exchange',
  title: 'Sell ВТС ‮DSU‬ now',
  lines: [
    { label: 'Аccount', value: 'main "\u{1f98a}"', disclosureClass: 'identifier' },
    { label: 'Side\n', value: 'sell\\buy\t', disclosureClass: 'terms' },
  ],
  consequences: 'Sends 0.01 BTC.\nThen ‮reverses‬.',
  feeExplanation: 'Fee: 6 USD \u{1f600}',
  expiresAt: '2026-11-24T11:00:00.000Z',
};
const summaryOf = (id: string, of: DecisionMaterial) => ({
  actionId: id,
  title: of.title,
  effectType: of.effectType,
  assignedAt: '2026-11-24T09:50:00.000Z',
  expiresAt: of.expiresAt,
});
const notifiedActionId = `act_${'3c'.repeat(16)}`;
const rejectOnlyActionId = `act_${'6d'.repeat(16)}`;
const otherMaterial = (title: string): DecisionMaterial => ({ ...material, title });
const proposals = [
  { summary: summaryOf(actionId, material), material, outcomes: ['approve', 'reject'] as const },
  {
    summary: summaryOf(hostileActionId, hostileMaterial),
    material: hostileMaterial,
    outcomes: ['approve', 'reject'] as const,
  },
  {
    summary: summaryOf(notifiedActionId, otherMaterial('Buy 0.02 BTC with USD')),
    material: otherMaterial('Buy 0.02 BTC with USD'),
    outcomes: [] as const,
  },
  {
    summary: summaryOf(rejectOnlyActionId, otherMaterial('Buy 0.03 BTC with USD')),
    material: otherMaterial('Buy 0.03 BTC with USD'),
    outcomes: ['reject'] as const,
  },
];
const listedTitle = '"Buy 0.01 BTC with USD"';

afterEach(() => {
  closeTestStendars();
});

interface Harness {
  readonly page: ChromePage;
  readonly stendar: TestStendar;
  readonly pairing: PairingAttempt;
  readonly origin: string;
  readonly restartRelay: () => Promise<void>;
  readonly stopRelay: () => Promise<void>;
}

const quietLogger = () => new ConsoleLogger({}, { write: () => {} });

const relayOn = (port: number) =>
  startRelayEdgeFixture({
    port,
    env: {
      STENDAR_RELAY_PAGE_DIRECTORY: pageDirectory,
      STENDAR_RELAY_MAX_NEW_CONNECTIONS_PER_ADDRESS_PER_MINUTE: '600',
    },
    logger: quietLogger(),
  });

const setUp = async (): Promise<Harness> => {
  let relay = await relayOn(0);
  const { port } = relay;
  onTestFinished(() => relay.stop());
  const origin = `http://localhost:${String(port)}`;
  const page = await openChromePage({ profilePrefix: 'stendar-phone-page-browser-' });
  const stendar = await startTestStendar({
    relayUrl: `ws://localhost:${String(port)}${RELAY_PATH}`,
    pageOrigin: origin,
    proposals,
  });
  return {
    page,
    stendar,
    pairing: await stendar.openPairing(),
    origin,
    stopRelay: () => relay.stop(),
    restartRelay: async () => {
      await relay.stop();
      relay = await relayOn(port);
    },
  };
};

const terminalCode = SHOWN_CODE;
const codePrompt = 'Type the code from the terminal';

const typeCode = async (page: ChromePage, code: string) => {
  await page.evaluate(`document.querySelector('#terminal-code').value = ${JSON.stringify(code)}`);
  await page.click('#code-entry button');
};

const pairFromOpenLink = async (page: ChromePage, pairing: PairingAttempt) => {
  await page.click('#pair');
  const candidate = await pairing.candidate;
  await page.waitForText(codePrompt);
  return candidate;
};

const startPairing = async ({ page, pairing }: Harness) => {
  await page.navigate(pairing.link);
  return pairFromOpenLink(page, pairing);
};

const confirmPairing = async (page: ChromePage, pairing: PairingAttempt) => {
  await typeCode(page, terminalCode);
  await pairing.acceptCode();
  await page.waitForText('Connected');
  await page.waitForText(listedTitle);
};

const pairPage = async (harness: Harness) => {
  await startPairing(harness);
  await confirmPairing(harness.page, harness.pairing);
};

const registerPasskey = async (harness: Harness) => {
  await harness.page.click('#register-passkey');
  await harness.stendar.passkey;
  await harness.page.waitForText('This phone has a passkey.');
};

const openProposal = async (page: ChromePage, selector: string) => {
  await page.click(selector);
  await page.waitForText('Proposed action');
  await page.waitForText('Action ID');
};

const shownTerms = (page: ChromePage) =>
  page.evaluate(
    `[...document.querySelectorAll('dl.terms dt')].map((term) => [term.textContent, term.nextElementSibling?.textContent])`,
  );

const outsideLinks = (page: ChromePage) =>
  page.evaluate(
    `[...document.querySelectorAll('a[href]')].map((link) => link.href).filter((href) => new URL(href).origin !== location.origin)`,
  );

const fragment = (page: ChromePage) => page.evaluate('location.hash');

const pairingSecrets = (link: string): readonly string[] => {
  const parsed = parsePairingLink(link);
  if (parsed.kind !== 'pairing-code') throw new Error(`${link} is not a pairing link`);
  const secret = Buffer.from(parsed.code.pairingSecret);
  return [new URL(link).hash.slice(1), secret.toString('base64url'), secret.toString('hex')];
};

const pageAddress = (url: string, origin: string): boolean =>
  url === `${origin}/` || url.startsWith(`${origin}/#`);

const secretsSentFrom = (page: ChromePage, origin: string, secrets: readonly string[]) =>
  [
    ...page.requestedUrls().filter((url) => !pageAddress(url, origin)),
    ...page.sentWebSocketFrames(),
  ].filter((sent) => secrets.some((secret) => sent.includes(secret)));

const decisionButtonIds = (page: ChromePage) =>
  page.evaluate(
    `[...document.querySelectorAll('button')].map((button) => button.id).filter((id) => id === 'approve' || id === 'reject')`,
  );

const buttonLabels = (page: ChromePage) =>
  page.evaluate(`[...document.querySelectorAll('button')].map((button) => button.textContent)`);

const storedKeys = `
(async () => {
  const found = [];
  const visit = (value) => {
    if (value instanceof CryptoKey) found.push(value);
    else if (value !== null && typeof value === 'object' && !ArrayBuffer.isView(value)) Object.values(value).forEach(visit);
  };
  for (const { name, version } of await indexedDB.databases()) {
    const database = await new Promise((settle, fail) => {
      const opening = indexedDB.open(name, version);
      opening.onsuccess = () => settle(opening.result);
      opening.onerror = () => fail(opening.error);
    });
    for (const store of database.objectStoreNames) {
      const values = await new Promise((settle, fail) => {
        const reading = database.transaction(store).objectStore(store).getAll();
        reading.onsuccess = () => settle(reading.result);
        reading.onerror = () => fail(reading.error);
      });
      values.forEach(visit);
    }
    database.close();
  }
  return Promise.all(found.map(async (key) => ({
    type: key.type,
    algorithm: key.algorithm.name,
    extractable: key.extractable,
    usages: key.usages,
    exported: await crypto.subtle.exportKey('pkcs8', key).then(() => 'exported', (error) => error.name),
  })));
})()`;

const damageStoredPairing = `
(async () => {
  const database = await new Promise((settle, fail) => {
    const opening = indexedDB.open('stendar-phone-page');
    opening.onsuccess = () => settle(opening.result);
    opening.onerror = () => fail(opening.error);
  });
  await new Promise((settle, fail) => {
    const writing = database.transaction('pairing', 'readwrite');
    writing.objectStore('pairing').put({ version: 1 }, 'current');
    writing.oncomplete = () => settle(undefined);
    writing.onerror = () => fail(writing.error);
  });
  database.close();
})()`;

const pushKeys = {
  p256dh: createECDH('prime256v1').generateKeys().toString('base64url'),
  auth: randomBytes(16).toString('base64url'),
};
const pushEndpoint = 'https://fcm.googleapis.com/fcm/send/phone-page-test';

const fakePushService = (options: {
  readonly permission: NotificationPermission;
  readonly endpoint: string;
}) => `
(() => {
  globalThis.__push = { subscribed: [], unsubscribed: 0, held: null };
  const bytes = (text) => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (character) => character.charCodeAt(0)).buffer;
  const keys = ${JSON.stringify(pushKeys)};
  Notification.requestPermission = () => Promise.resolve(${JSON.stringify(options.permission)});
  PushManager.prototype.getSubscription = () => Promise.resolve(globalThis.__push.held);
  PushManager.prototype.subscribe = (requested) => {
    const key = new Uint8Array(requested.applicationServerKey);
    globalThis.__push.subscribed.push({ userVisibleOnly: requested.userVisibleOnly, applicationServerKey: Array.from(key) });
    globalThis.__push.held = {
      endpoint: ${JSON.stringify(options.endpoint)},
      options: { applicationServerKey: key.buffer },
      getKey: (name) => bytes(keys[name]),
      unsubscribe: () => {
        globalThis.__push.unsubscribed += 1;
        globalThis.__push.held = null;
        return Promise.resolve(true);
      },
    };
    return Promise.resolve(globalThis.__push.held);
  };
})()`;

const pushServiceRecord = (page: ChromePage) =>
  page.evaluate(
    '({ subscribed: globalThis.__push.subscribed, unsubscribed: globalThis.__push.unsubscribed })',
  );

const requestTypes = (stendar: TestStendar) => stendar.requests().map((request) => request.type);

describe('the phone page in headless Chrome', () => {
  it('asks for the code the terminal shows once the handshake completes, proves the code typed with or without its space to Stendar, and drops the pairing code from its address', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();

    await startPairing(harness);
    expect(await fragment(harness.page)).toBe('');
    await typeCode(harness.page, '042 817');

    await expect(harness.pairing.nextTry()).resolves.toEqual({ matched: true });
    await harness.page.waitForText('Checking the code with Stendar.');
  }, 60_000);

  it('asks again with the tries left when Stendar refuses a code, and says that Stendar ended the pairing and stored no phone after the last wrong code', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await startPairing(harness);

    await typeCode(harness.page, '111111');
    await harness.pairing.refuseCode(2);
    await harness.page.waitForText(
      'Stendar did not accept that code. Check it against the terminal. If it matches, this link may not have come from your terminal. You have 2 tries left.',
    );
    await typeCode(harness.page, '222222');
    await harness.pairing.refuseCode(1);
    await harness.page.waitForText('You have 1 try left.');
    await typeCode(harness.page, '333333');
    await harness.pairing.refuseCode(0);
    await harness.page.waitForText('Pairing did not finish');

    const shown = await harness.page.text();
    expect(shown).toContain('stored no phone');
    expect(shown).not.toContain(revokeCommand);
  }, 60_000);

  it('takes three codes for one pairing however many tries the other end says are left, then ends the pairing', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await startPairing(harness);

    await typeCode(harness.page, '111111');
    await harness.pairing.refuseCode(2);
    await harness.page.waitForText('You have 2 tries left.');
    await typeCode(harness.page, '222222');
    await harness.pairing.refuseCode(2);
    await harness.page.waitForText('You have 1 try left.');
    await typeCode(harness.page, '333333');
    await harness.pairing.refuseCode(2);
    await harness.page.waitForText('Pairing did not finish');

    expect(await harness.page.text()).toContain('stored no phone');
  }, 60_000);

  it('ends the pairing as not proved by Stendar when the other end answers one code share twice', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    const twice = await harness.stendar.openPairing({ answersEachShareTwice: true });
    await harness.page.navigate(twice.link);
    await pairFromOpenLink(harness.page, twice);

    await typeCode(harness.page, terminalCode);
    await harness.page.waitForText('Stendar did not prove that it made this link.');

    expect(harness.stendar.pinnedSessions()).toBe(0);
  }, 60_000);

  it('stores no pairing and says the link may not have come from the terminal when the other end cannot confirm the code the person typed', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    const forged = await harness.stendar.openPairing({ shownCode: '000000' });
    await harness.page.navigate(forged.link);
    await pairFromOpenLink(harness.page, forged);

    await typeCode(harness.page, terminalCode);
    await forged.acceptCode();
    await harness.page.waitForText('Pairing did not finish');

    const shown = await harness.page.text();
    expect(shown).toContain('this link may not have come from your terminal');
    expect(shown).toContain('This phone stored nothing.');
    expect(harness.stendar.pinnedSessions()).toBe(0);
  }, 60_000);

  it('sends the pairing code and the secret inside it nowhere but its own address while it pairs and runs', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    const secrets = pairingSecrets(harness.pairing.link);
    await pairPage(harness);
    await openProposal(harness.page, '.proposals button');

    const leaked = secretsSentFrom(harness.page, harness.origin, secrets);

    expect(harness.page.sentWebSocketFrames().length).toBeGreaterThan(0);
    expect(harness.page.requestedUrls().some((url) => new URL(url).protocol === 'ws:')).toBe(true);
    expect(leaked).toEqual([]);
  }, 60_000);

  it('keeps the phone key in IndexedDB as an X25519 private key that the page cannot export', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);

    expect(await harness.page.evaluate(storedKeys)).toEqual([
      {
        type: 'private',
        algorithm: 'X25519',
        extractable: false,
        usages: ['deriveBits'],
        exported: 'InvalidAccessError',
      },
    ]);
  }, 60_000);

  it("lists the waiting proposals after pairing and shows a proposal's terms with each character outside printable ASCII as its \\u code, as stendar proposals decide shows them, over its decision buttons", async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);

    await openProposal(harness.page, `[data-action-id="${hostileActionId}"]`);

    expect(await shownTerms(harness.page)).toEqual([
      ['Action ID', `"${hostileActionId}"`],
      ['Title', '"Sell \\u0412\\u0422\\u0421 \\u202eDSU\\u202c now"'],
      ['\\u0410ccount', '"main \\"\\ud83e\\udd8a\\""'],
      ['Side\\n', '"sell\\\\buy\\t"'],
      ['Consequences', 'Sends 0.01 BTC.\\nThen \\u202ereverses\\u202c.'],
      ['Fees', 'Fee: 6 USD \\ud83d\\ude00'],
      ['Expiry', matching.stringMatching(/^ends .+ \(2026-11-24T11:00:00\.000Z\)$/u)],
    ]);
    expect(
      ((await buttonLabels(harness.page)) as string[]).filter((label) =>
        /approve|reject|stop/iu.test(label),
      ),
    ).toEqual(['Approve', 'Reject', 'Emergency stop']);
    expect(requestTypes(harness.stendar).sort()).toEqual([
      'list-waiting-proposals',
      'read-decision-material',
      'read-notifications',
    ]);
  }, 60_000);

  it('offers only the outcomes the proposal came with, so a phone that may decide nothing shows no decision button', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);

    await openProposal(harness.page, `[data-action-id="${notifiedActionId}"]`);
    const whenItDecidesNothing = {
      buttons: await decisionButtonIds(harness.page),
      text: await harness.page.text(),
    };
    await harness.page.click('#back');
    await harness.page.waitForText(listedTitle);
    await openProposal(harness.page, `[data-action-id="${rejectOnlyActionId}"]`);

    expect(whenItDecidesNothing.buttons).toEqual([]);
    expect(whenItDecidesNothing.text).toContain('This phone decides nothing.');
    expect(whenItDecidesNothing.text).not.toContain('to approve here');
    expect(await decisionButtonIds(harness.page)).toEqual(['reject']);
  }, 60_000);

  it("loads nothing from another origin, links out only to the privacy policy and terms, and breaks no rule of the relay's content security policy", async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await harness.page.navigate(harness.pairing.link);
    await harness.page.waitForText('Pair this phone');
    const pairingScreenLinks = await outsideLinks(harness.page);

    await pairFromOpenLink(harness.page, harness.pairing);
    await confirmPairing(harness.page, harness.pairing);
    await openProposal(harness.page, '.proposals button');

    const host = new URL(harness.origin).host;
    expect(pairingScreenLinks).toEqual(legalLinks);
    expect(await outsideLinks(harness.page)).toEqual(legalLinks);
    expect(
      harness.page
        .requestedUrls()
        .filter(
          (url) => new URL(url).host !== host || !['http:', 'ws:'].includes(new URL(url).protocol),
        ),
    ).toEqual([]);
    const responses = harness.page.responses();
    expect(responses.map((response) => new URL(response.url).pathname)).toContain('/page.js');
    expect(
      responses.filter(
        (response) => response.headers['Content-Security-Policy'] !== PAGE_CONTENT_SECURITY_POLICY,
      ),
    ).toEqual([]);
    expect(await harness.page.violations()).toEqual([]);
    expect(harness.page.exceptions()).toEqual([]);
  }, 60_000);

  it('reconnects with its stored key when the page opens again and lists the waiting proposals again', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);

    await harness.page.navigate(`${harness.origin}/`);
    await harness.page.waitForText('Connected');
    await harness.page.waitForText(listedTitle);

    expect(harness.stendar.pinnedSessions()).toBe(2);
  }, 60_000);

  it('resumes its pairing when a Home Screen app opens again at the link it paired with', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);

    await harness.page.load(harness.pairing.link);
    await harness.page.waitForText('Connected');
    await harness.page.waitForText(listedTitle);

    expect(harness.stendar.pinnedSessions()).toBe(2);
    expect(await buttonLabels(harness.page)).not.toContain('Pair this phone');
    expect(await fragment(harness.page)).toBe('');
  }, 60_000);

  it('keeps the newer pairing when the page opens again at the link of an older pairing, and offers to pair when it opens at a new link', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);
    const newer = await harness.stendar.openPairing();

    await harness.page.load(newer.link);
    await harness.page.waitForText('Connected');
    await harness.page.waitForText('This link is for a new pairing.');
    await harness.page.click('#pair-new-link');
    await harness.page.waitForText('Pairing again replaces');
    await pairFromOpenLink(harness.page, newer);
    await confirmPairing(harness.page, newer);
    const sessionsBefore = harness.stendar.pinnedSessions();

    await harness.page.load(harness.pairing.link);
    await harness.page.waitForText('Connected');
    await harness.page.waitForText(listedTitle);

    expect(harness.stendar.pinnedSessions()).toBe(sessionsBefore + 1);
    expect(await harness.page.text()).not.toContain('This link is for a new pairing.');
  }, 60_000);

  it('says that the key is gone and how to pair again when the browser cleared the page storage', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);

    await harness.page.clearStorage(harness.origin);
    await harness.page.navigate(`${harness.origin}/`);
    await harness.page.waitForText('This page holds no paired key.');

    const shown = await harness.page.text();
    expect(shown).toContain('the key is gone');
    expect(shown).toContain(revokeCommand);
    expect(shown).toContain('stendar relay pair');
  }, 60_000);

  it('says that the key is gone and how to revoke the old phone when a Home Screen app whose storage was cleared opens at its old link', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);

    await harness.page.clearStorage(harness.origin);
    await harness.page.load(harness.pairing.link);
    await harness.page.waitForText('Pair this phone');
    const offered = await harness.page.text();
    await harness.page.click('#pair');
    await harness.page.waitForText('The relay has no open pairing for this link.');

    expect(offered).toContain('the key is gone');
    expect(offered).toContain(revokeCommand);
    const failed = await harness.page.text();
    expect(failed).toContain('the key is gone');
    expect(failed).toContain(revokeCommand);
  }, 60_000);

  it('pairs with a pasted new link when a Home Screen app opens at a used link, and resumes that pairing when the app opens at the used link again', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);
    await harness.page.clearStorage(harness.origin);
    await harness.page.load(harness.pairing.link);
    await harness.page.click('#pair');
    await harness.page.waitForText('The relay has no open pairing for this link.');
    const newer = await harness.stendar.openPairing();

    await harness.page.evaluate(
      `document.querySelector('#pairing-link').value = ${JSON.stringify(newer.link)}`,
    );
    await harness.page.click('#use-link');
    await harness.page.waitForText('This pairs the phone with the Stendar');
    await pairFromOpenLink(harness.page, newer);
    await confirmPairing(harness.page, newer);
    await harness.page.load(harness.pairing.link);
    await harness.page.waitForText('Connected');
    await harness.page.waitForText(listedTitle);

    expect(await harness.page.text()).not.toContain('This link is for a new pairing.');
  }, 60_000);

  it('says that the key is gone when the page cannot use its stored pairing, even when it opens at a pairing link', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);

    await harness.page.evaluate(damageStoredPairing);
    await harness.page.load(harness.pairing.link);
    await harness.page.waitForText('This page can no longer use the key it stored');

    expect(await harness.page.text()).toContain(revokeCommand);
  }, 60_000);

  it('registers a platform passkey that verified the person, on the challenge Stendar issued and the origin of this page', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await harness.page.addPlatformAuthenticator({ verifiesUser: true });
    await pairPage(harness);

    await harness.page.click('#register-passkey');
    const passkey = await harness.stendar.passkey;
    await harness.page.waitForText('This phone has a passkey.');

    const publicKey = createPublicKey({
      key: Buffer.from(passkey.publicKey, 'base64url'),
      format: 'der',
      type: 'spki',
    });
    expect(passkey.algorithm).toBe(-7);
    expect(passkey.credentialId).toMatch(/^[A-Za-z0-9_-]{16,}$/u);
    expect(publicKey.asymmetricKeyDetails).toEqual({ namedCurve: 'prime256v1' });
    expect(harness.stendar.requests().map((request) => request.type)).toEqual(
      matching.arrayContaining(['begin-passkey-registration', 'register-passkey']),
    );
  }, 60_000);

  it('sends Stendar no passkey when the phone does not verify the person', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await harness.page.addPlatformAuthenticator({ verifiesUser: false });
    await pairPage(harness);

    await harness.page.click('#register-passkey');
    await harness.page.waitForText('No passkey was registered.');

    expect(harness.stendar.requests().map((request) => request.type)).not.toContain(
      'register-passkey',
    );
  }, 60_000);

  it('says when Stendar refuses the passkey, and replaces the same passkey on the phone when the person tries again', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await harness.page.addPlatformAuthenticator({ verifiesUser: true });
    await pairPage(harness);
    harness.stendar.refuse('register-passkey', 'unavailable');

    await harness.page.click('#register-passkey');
    await harness.page.waitForText('Stendar did not accept the passkey.');
    await harness.page.click('#register-passkey');
    await vi.waitFor(
      () => {
        expect(
          harness.stendar.requests().filter((request) => request.type === 'register-passkey'),
        ).toHaveLength(2);
      },
      { timeout: 15_000 },
    );
    await harness.page.waitForText('Stendar did not accept the passkey.');

    expect(await harness.page.credentialCount()).toBe(1);
  }, 60_000);

  it('tells the person to revoke this phone and pair again when Stendar already holds its passkey, and offers no retry that would replace the credential again', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await harness.page.addPlatformAuthenticator({ verifiesUser: true });
    await pairPage(harness);
    harness.stendar.refuse('register-passkey', 'passkey-already-registered');

    await harness.page.click('#register-passkey');
    await harness.page.waitForText('Stendar already has a passkey for this phone');

    expect(await harness.page.text()).toContain(revokeCommand);
    expect(
      await harness.page.evaluate(`document.querySelector('#register-passkey') === null`),
    ).toBe(true);
  }, 60_000);

  it('offers no passkey registration while Stendar is offline', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await harness.page.addPlatformAuthenticator({ verifiesUser: true });
    await pairPage(harness);

    harness.stendar.goOffline();
    await harness.page.waitForText('Stendar is offline');
    await harness.page.click('#register-passkey');

    expect(
      await harness.page.evaluate(`document.querySelector('#register-passkey').disabled`),
    ).toBe(true);
    expect(await harness.page.text()).not.toContain('Waiting for your phone.');
    expect(await harness.page.credentialCount()).toBe(0);
  }, 60_000);

  it('approves a proposal the person confirms with the passkey, and lists it no more', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await harness.page.addPlatformAuthenticator({ verifiesUser: true });
    await pairPage(harness);
    await registerPasskey(harness);
    await openProposal(harness.page, `[data-action-id="${actionId}"]`);

    await harness.page.click('#approve');
    await harness.page.waitForText('Approved: Buy 0.01 BTC with USD');

    expect(harness.stendar.decisions()).toEqual([{ actionId, outcome: 'approved_once' }]);
    await harness.page.click('#back');
    await harness.page.waitForText('Sell');
    expect(await harness.page.text()).not.toContain(listedTitle);
  }, 60_000);

  it('rejects a proposal the person confirms with the passkey', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await harness.page.addPlatformAuthenticator({ verifiesUser: true });
    await pairPage(harness);
    await registerPasskey(harness);
    await openProposal(harness.page, `[data-action-id="${actionId}"]`);

    await harness.page.click('#reject');
    await harness.page.waitForText('Rejected: Buy 0.01 BTC with USD');

    expect(harness.stendar.decisions()).toEqual([{ actionId, outcome: 'rejected' }]);
  }, 60_000);

  it('offers no approval on a phone with no passkey, and asks for one instead', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);
    await openProposal(harness.page, `[data-action-id="${actionId}"]`);

    await harness.page.click('#approve');

    expect(await harness.page.evaluate(`document.querySelector('#approve').disabled`)).toBe(true);
    expect(await harness.page.evaluate(`document.querySelector('#reject').disabled`)).toBe(false);
    expect(await harness.page.text()).toContain(
      'Register a passkey for this phone to approve here.',
    );
    expect(harness.stendar.requests().map((request) => request.type)).not.toContain(
      'begin-decision',
    );
  }, 60_000);

  it('rejects a proposal from a phone with no passkey, asking for none', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);
    await openProposal(harness.page, `[data-action-id="${actionId}"]`);

    await harness.page.click('#reject');
    await harness.page.waitForText('Rejected: Buy 0.01 BTC with USD');

    expect(harness.stendar.decisions()).toEqual([{ actionId, outcome: 'rejected' }]);
    expect(
      harness.stendar
        .requests()
        .filter((request) => request.type === 'decide')
        .map((request) => request.assertion),
    ).toEqual([undefined]);
  }, 60_000);

  it('says that this phone may not decide the proposal when Stendar rules the decision out', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await harness.page.addPlatformAuthenticator({ verifiesUser: true });
    await pairPage(harness);
    await registerPasskey(harness);
    harness.stendar.refuse('begin-decision', 'not-allowed');
    await openProposal(harness.page, `[data-action-id="${actionId}"]`);

    await harness.page.click('#approve');
    await harness.page.waitForText('This phone may not decide this proposal.');

    expect(harness.stendar.decisions()).toEqual([]);
    expect(await harness.page.credentialCount()).toBe(1);
  }, 60_000);

  it('says that the proposal moved on when Stendar no longer has it to decide', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);
    harness.stendar.refuse('begin-decision', 'not-found');
    await openProposal(harness.page, `[data-action-id="${actionId}"]`);

    await harness.page.click('#reject');
    await harness.page.waitForText('This proposal moved on.');

    expect(harness.stendar.decisions()).toEqual([]);
  }, 60_000);

  it.for([
    [
      'assertion-rejected',
      'Stendar did not accept the confirmation from this phone.',
      'decide',
      true,
    ],
    [
      'emergency-stop',
      'An emergency stop holds this proposal, so it cannot start. After a resume, ask for a new proposal.',
      'list-waiting-proposals',
      false,
    ],
  ] as const)(
    'says why Stendar refused an approval with %s, and offers another decision only while one can follow',
    { timeout: 60_000 },
    async ([code, text, lastRequest, offered], context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: browserPath !== undefined,
        reason: noBrowser,
      });
      const harness = await setUp();
      await harness.page.addPlatformAuthenticator({ verifiesUser: true });
      await pairPage(harness);
      await registerPasskey(harness);
      harness.stendar.refuse('decide', code);
      await openProposal(harness.page, `[data-action-id="${actionId}"]`);

      await harness.page.click('#approve');
      await harness.page.waitForText(text);
      await vi.waitFor(() => expect(requestTypes(harness.stendar).at(-1)).toBe(lastRequest), {
        timeout: 10_000,
      });

      expect(((await buttonLabels(harness.page)) as string[]).includes('Approve')).toBe(offered);
      expect(harness.stendar.decisions()).toEqual([]);
    },
  );

  it('stops everything on a confirmed emergency stop, with no passkey on the phone', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);

    await harness.page.click('#ask-stop');
    await harness.page.waitForText('Stop everything now?');
    await harness.page.click('#stop');
    await harness.page.waitForText(
      `Stendar is stopped. It cancelled ${String(proposals.length)} actions.`,
    );

    expect(harness.stendar.stops()).toBe(1);
    expect(await harness.page.text()).toContain('stendar emergency resume');
    await harness.page.waitForText('No proposal waits for your decision.');
  }, 60_000);

  it('does not say how many actions were cancelled when Stendar names no number', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);
    harness.stendar.leaveWorkToCancel();

    await harness.page.click('#ask-stop');
    await harness.page.click('#stop');
    await harness.page.waitForText(
      'Stendar is stopped. It could not confirm yet that it cancelled every waiting action. None of them can start.',
    );

    expect(harness.stendar.stops()).toBe(1);
  }, 60_000);

  it('keeps going when the person turns the emergency stop down', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);

    await harness.page.click('#ask-stop');
    await harness.page.waitForText('Stop everything now?');
    await harness.page.click('#keep-going');
    await harness.page.waitForText('Stop everything: Stendar cancels every action');

    expect(harness.stendar.stops()).toBe(0);
  }, 60_000);

  it.for([
    {
      name: 'did not record it',
      code: 'nothing-recorded',
      said: 'Stendar could not record this stop, so it stopped nothing. A stop that was already in force still holds.',
    },
    {
      name: 'cannot say whether it recorded it',
      code: 'unavailable',
      said: 'This phone does not know whether Stendar recorded this stop, so it may be in force. Send the stop again, or check at the terminal with stendar emergency list.',
    },
  ] as const)(
    'says so and offers the stop again when Stendar $name',
    { timeout: 60_000 },
    async ({ code, said }, context) => {
      requireLane(context, {
        lane: 'ubuntu-latest',
        condition: browserPath !== undefined,
        reason: noBrowser,
      });
      const harness = await setUp();
      await pairPage(harness);
      harness.stendar.refuse('emergency-stop', code);

      await harness.page.click('#ask-stop');
      await harness.page.click('#stop');
      await harness.page.waitForText(said);

      expect(await harness.page.text()).not.toContain('refused the stop');
      expect(await buttonLabels(harness.page)).toContain('Try again');
    },
  );

  it('says that Stendar refused the stop when it did', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);
    harness.stendar.refuse('emergency-stop', 'not-found');

    await harness.page.click('#ask-stop');
    await harness.page.click('#stop');
    await harness.page.waitForText('Stendar refused the stop.');

    expect(await buttonLabels(harness.page)).toContain('Try again');
  }, 60_000);

  it('sends a new stop when the person retries one whose answer never came, so Stendar is stopped whatever happened since', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);
    harness.stendar.loseAnswerAndGoOffline('emergency-stop');

    await harness.page.click('#ask-stop');
    await harness.page.click('#stop');
    await harness.page.waitForText(
      'This phone does not know whether Stendar recorded this stop, so it may be in force.',
    );
    await harness.stendar.comeOnline();
    await harness.page.waitForText('Connected');
    await harness.page.click('#ask-stop');
    await harness.page.click('#stop');
    await harness.page.waitForText('Stendar is stopped. It had nothing to cancel.');

    const stopIds = harness.stendar
      .requests()
      .flatMap((request) => (request.type === 'emergency-stop' ? [request.stopId] : []));
    expect(stopIds).toHaveLength(2);
    expect(new Set(stopIds).size).toBe(2);
    expect(harness.stendar.stops()).toBe(2);
  }, 60_000);

  it('says that Stendar could not list the waiting proposals when Stendar refuses the list', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    harness.stendar.refuse('list-waiting-proposals', 'unavailable');
    await startPairing(harness);
    await typeCode(harness.page, terminalCode);
    await harness.pairing.acceptCode();

    await harness.page.waitForText('Stendar could not list the waiting proposals.');

    expect(await harness.page.text()).not.toContain('Waiting for Stendar.');
  }, 60_000);

  it('says that Stendar could not read a proposal, rather than that it no longer waits, when Stendar fails to read it, and reads it on a retry', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);
    harness.stendar.refuse('read-decision-material', 'unavailable');

    await harness.page.click(`[data-action-id="${actionId}"]`);
    await harness.page.waitForText('Stendar could not read this proposal.');
    expect(await harness.page.text()).not.toContain('no longer waits');

    harness.stendar.refuse('read-decision-material', 'not-found');
    await harness.page.click('#retry');
    await harness.page.waitForText('This proposal no longer waits for your decision.');
  }, 60_000);

  it('names the stop when an opened proposal is held by one, and offers no decision', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);
    harness.stendar.refuse('read-decision-material', 'emergency-stop');

    await harness.page.click(`[data-action-id="${actionId}"]`);
    await harness.page.waitForText(
      'An emergency stop holds this proposal, so it cannot start. After a resume, ask for a new proposal.',
    );

    const labels = (await buttonLabels(harness.page)) as string[];
    expect(labels.filter((label) => ['Approve', 'Reject'].includes(label))).toEqual([]);
  }, 60_000);

  it('reconnects when Stendar goes offline and comes back', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);

    harness.stendar.goOffline();
    await harness.page.waitForText('Stendar is offline');
    await harness.stendar.comeOnline();
    await harness.page.waitForText('Connected');

    expect(harness.stendar.pinnedSessions()).toBe(2);
  }, 60_000);

  it('reconnects when its relay connection closes and the relay comes back', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);

    await harness.restartRelay();
    await vi.waitFor(
      async () => {
        expect(
          await harness.page.evaluate(`document.querySelector('#status').textContent`),
        ).not.toBe('Connected');
      },
      { timeout: 15_000 },
    );
    await harness.stendar.comeOnline();
    await harness.page.evaluate(`document.dispatchEvent(new Event('visibilitychange'))`);
    await vi.waitFor(
      () => {
        expect(harness.stendar.pinnedSessions()).toBe(2);
      },
      { timeout: 15_000 },
    );
    await harness.page.waitForText('Connected');
  }, 60_000);

  it('says that Stendar ended the pairing, and gives no revoke advice, when Stendar ends it before the phone sent a code', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await startPairing(harness);

    harness.pairing.decline();
    await harness.page.waitForText('Stendar ended the pairing.');

    const shown = await harness.page.text();
    expect(shown).toContain('Run stendar relay pair again');
    expect(shown).not.toContain(revokeCommand);
  }, 60_000);

  it('tells the person to revoke the phone when the relay connection closes after the phone sent the code', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await startPairing(harness);
    await typeCode(harness.page, terminalCode);
    await harness.pairing.nextTry();

    await harness.stopRelay();
    await harness.page.waitForText('Pairing did not finish');

    expect(await harness.page.text()).toContain(revokeCommand);
  }, 60_000);

  it('tells the person to revoke the phone when Stendar sends something other than the mailbox after the phone sent the code', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await startPairing(harness);
    await typeCode(harness.page, terminalCode);

    await harness.pairing.answerInsteadOfAssignment({
      version: 1,
      type: 'error',
      requestId: null,
      code: 'unavailable',
    });
    await harness.page.waitForText('Pairing did not finish');

    expect(await harness.page.text()).toContain(revokeCommand);
  }, 60_000);

  it('refuses a pairing link made for another relay, names that relay and opens no connection', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    const otherRelayLink = pairingLink({
      relayUrl: 'wss://relay.example/relay',
      deviceToken: createRelayToken(),
      runtimeTokenHash: await hashRelayToken(createRelayToken()),
      responderKey: globalThis.crypto.getRandomValues(new Uint8Array(32)),
      pairingSecret: globalThis.crypto.getRandomValues(new Uint8Array(32)),
    });

    await harness.page.navigate(`${harness.origin}/${new URL(otherRelayLink).hash}`);
    await harness.page.waitForText('relay.example');

    expect(await harness.page.text()).toContain('another relay');
    expect(await fragment(harness.page)).toBe('');
    expect(harness.page.requestedUrls().filter((url) => new URL(url).protocol === 'ws:')).toEqual(
      [],
    );
  }, 60_000);

  it('keeps its pairing running when it opens at a link made for another relay', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);
    const otherRelayLink = pairingLink({
      relayUrl: 'wss://relay.example/relay',
      deviceToken: createRelayToken(),
      runtimeTokenHash: await hashRelayToken(createRelayToken()),
      responderKey: globalThis.crypto.getRandomValues(new Uint8Array(32)),
      pairingSecret: globalThis.crypto.getRandomValues(new Uint8Array(32)),
    });

    await harness.page.load(`${harness.origin}/${new URL(otherRelayLink).hash}`);
    await harness.page.waitForText('relay.example');
    await harness.page.waitForText('Connected');
    await harness.page.waitForText(listedTitle);

    expect(await harness.page.text()).toContain(listedTitle);
    expect(await fragment(harness.page)).toBe('');
  }, 60_000);

  it('still names the other relay when it reopens at the other relay link it opened at before pairing from a later link', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    const otherRelayLink = pairingLink({
      relayUrl: 'wss://relay.example/relay',
      deviceToken: createRelayToken(),
      runtimeTokenHash: await hashRelayToken(createRelayToken()),
      responderKey: globalThis.crypto.getRandomValues(new Uint8Array(32)),
      pairingSecret: globalThis.crypto.getRandomValues(new Uint8Array(32)),
    });
    const otherRelayAddress = `${harness.origin}/${new URL(otherRelayLink).hash}`;
    await harness.page.load(otherRelayAddress);
    await harness.page.waitForText('relay.example');
    await harness.page.evaluate(
      `location.hash = ${JSON.stringify(new URL(harness.pairing.link).hash)}`,
    );
    await harness.page.waitForText('This pairs the phone with the Stendar');
    await pairFromOpenLink(harness.page, harness.pairing);
    await confirmPairing(harness.page, harness.pairing);

    await harness.page.load(otherRelayAddress);
    await harness.page.waitForText('Connected');
    await harness.page.waitForText(listedTitle);

    expect(await harness.page.text()).toContain('relay.example');
  }, 60_000);

  it('drops a new pairing link from its address while it keeps running the pairing it has', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);
    const newer = await harness.stendar.openPairing();

    await harness.page.load(newer.link);
    await harness.page.waitForText('Connected');
    await harness.page.waitForText('This link is for a new pairing.');

    expect(await fragment(harness.page)).toBe('');
    expect(await buttonLabels(harness.page)).toContain('Pair with this link instead');
  }, 60_000);
  it('subscribes with the key Stendar sent only after the phone allows notifications, sends Stendar the subscription, and drops it when the person stops notifications', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);
    await harness.page.waitForText('Notify me');
    await harness.page.evaluate(fakePushService({ permission: 'granted', endpoint: pushEndpoint }));

    await harness.page.click('#turn-on-notifications');
    await harness.page.waitForText(
      'This phone gets a notification when a proposal starts waiting.',
    );

    expect(harness.stendar.pushSubscription()).toEqual({ endpoint: pushEndpoint, ...pushKeys });
    expect(await pushServiceRecord(harness.page)).toEqual({
      subscribed: [
        { userVisibleOnly: true, applicationServerKey: [...harness.stendar.pushServerKey] },
      ],
      unsubscribed: 0,
    });
    expect(
      await harness.page.evaluate(
        'navigator.serviceWorker.getRegistration().then((registration) => new URL(registration.active.scriptURL).pathname)',
      ),
    ).toBe('/service-worker.js');

    await harness.page.click('#turn-off-notifications');
    await harness.page.waitForText('Notify me');

    expect(harness.stendar.pushSubscription()).toBeNull();
    expect(await pushServiceRecord(harness.page)).toEqual(
      matching.objectContaining({ unsubscribed: 1 }),
    );
    expect(await harness.page.violations()).toEqual([]);
  }, 60_000);

  it('subscribes to nothing and sends Stendar nothing when the phone does not allow notifications', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);
    await harness.page.waitForText('Notify me');
    await harness.page.evaluate(fakePushService({ permission: 'denied', endpoint: pushEndpoint }));

    await harness.page.click('#turn-on-notifications');
    await harness.page.waitForText('The phone did not allow notifications.');

    expect(await pushServiceRecord(harness.page)).toEqual(
      matching.objectContaining({ subscribed: [] }),
    );
    expect(requestTypes(harness.stendar)).not.toContain('turn-on-notifications');
    expect(harness.stendar.pushSubscription()).toBeNull();
  }, 60_000);

  it('sends Stendar no subscription from a push service that Stendar does not send to, and drops that subscription', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);
    await harness.page.waitForText('Notify me');
    await harness.page.evaluate(
      fakePushService({ permission: 'granted', endpoint: 'https://push.example.test/phone' }),
    );

    await harness.page.click('#turn-on-notifications');
    await harness.page.waitForText(
      'Stendar sends only to the push services of Apple, Google and Mozilla.',
    );

    expect(await pushServiceRecord(harness.page)).toEqual(
      matching.objectContaining({ unsubscribed: 1 }),
    );
    expect(requestTypes(harness.stendar)).not.toContain('turn-on-notifications');
  }, 60_000);

  it('drops the subscription on the phone when Stendar refuses it', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);
    await harness.page.waitForText('Notify me');
    await harness.page.evaluate(fakePushService({ permission: 'granted', endpoint: pushEndpoint }));
    harness.stendar.refuse('turn-on-notifications', 'invalid-request');

    await harness.page.click('#turn-on-notifications');
    await harness.page.waitForText('Stendar did not accept the change.');

    expect(await pushServiceRecord(harness.page)).toEqual(
      matching.objectContaining({ unsubscribed: 1 }),
    );
    expect(await buttonLabels(harness.page)).toContain('Notify me');
  }, 60_000);

  it('sends Stendar the subscription the browser holds now when the browser replaced the one Stendar has', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);
    await harness.page.waitForText('Notify me');
    await harness.page.evaluate(fakePushService({ permission: 'granted', endpoint: pushEndpoint }));
    await harness.page.click('#turn-on-notifications');
    await harness.page.waitForText(
      'This phone gets a notification when a proposal starts waiting.',
    );
    const replaced = `${pushEndpoint}-replaced`;

    await harness.page.evaluate(
      `globalThis.__push.held.endpoint = ${JSON.stringify(replaced)}; document.dispatchEvent(new Event('visibilitychange'))`,
    );

    await vi.waitFor(() => {
      expect(harness.stendar.pushSubscription()).toEqual({ endpoint: replaced, ...pushKeys });
    });
  }, 60_000);

  it('shows notifications as on when Stendar already sends them to this phone as the page opens again', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: browserPath !== undefined,
      reason: noBrowser,
    });
    const harness = await setUp();
    await pairPage(harness);
    await harness.page.waitForText('Notify me');
    await harness.page.evaluate(fakePushService({ permission: 'granted', endpoint: pushEndpoint }));
    await harness.page.click('#turn-on-notifications');
    await harness.page.waitForText(
      'This phone gets a notification when a proposal starts waiting.',
    );

    await harness.page.load(harness.origin);
    await harness.page.waitForText('Connected');
    await harness.page.waitForText('Stop notifications');

    expect(await buttonLabels(harness.page)).not.toContain('Notify me');
  }, 60_000);
});
