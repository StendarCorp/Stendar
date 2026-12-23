import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PAGE_CONTENT_SECURITY_POLICY } from '@stendar/relay';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PAGE_SCRIPT_ENTRIES, bundlePageScript, englishZodLocale } from '../scripts/bundle.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repositoryRoot = resolve(packageRoot, '..', '..');
const scratch = mkdtempSync(join(tmpdir(), 'stendar-phone-page-build-'));

const pageFiles = [
  'index.html',
  'licenses.txt',
  'manifest.webmanifest',
  'page.css',
  'page.js',
  'service-worker.js',
];
const legalLinks = ['https://stendar.com/legal/privacy', 'https://stendar.com/legal/terms'];

const buildInto = (name: string, environment: Record<string, string> = {}) => {
  const output = join(scratch, name);
  const built = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/build.ts', output], {
    cwd: packageRoot,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...environment },
    timeout: 60_000,
  });
  if (built.status !== 0) throw new Error(`the build failed:\n${built.stdout}\n${built.stderr}`);
  const page = join(output, 'page');
  return {
    page,
    names: readdirSync(page).sort(),
    read: (file: string) => readFileSync(join(page, file)),
    text: (file: string) => readFileSync(join(page, file), 'utf8'),
    sha256: readFileSync(join(output, 'page.sha256'), 'utf8'),
    stdout: built.stdout,
  };
};

let built: ReturnType<typeof buildInto>;

beforeAll(() => {
  built = buildInto('shared');
}, 90_000);

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const sha256Hex = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex');

const metaPolicy = (html: string): string | undefined =>
  /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/u.exec(html)?.[1];

describe('the phone page build', () => {
  it('writes the same page files and the same page SHA-256 in two builds into fresh directories under different time zones and locales', () => {
    const first = buildInto('first', { TZ: 'UTC', LANG: 'C', LC_ALL: 'C' });
    const second = buildInto('second', {
      TZ: 'Pacific/Auckland',
      LANG: 'de_DE.UTF-8',
      LC_ALL: 'de_DE.UTF-8',
    });

    expect(first.names).toEqual(pageFiles);
    expect(second.names).toEqual(first.names);
    for (const file of first.names) {
      expect(sha256Hex(second.read(file)), file).toBe(sha256Hex(first.read(file)));
    }
    expect(second.sha256).toBe(first.sha256);
  }, 120_000);

  it('records as the page SHA-256 the SHA-256 of the sha256sum listing of the page files sorted by name', () => {
    const listing = pageFiles.map((file) => `${sha256Hex(built.read(file))}  ./${file}\n`).join('');

    expect(built.sha256).toBe(`${sha256Hex(listing)}\n`);
    expect(built.stdout).toContain(`phone page SHA-256 ${sha256Hex(listing)}`);
  });

  it('references from its document, stylesheet and manifest only its own page files', () => {
    const html = built.text('index.html');
    const references = [...html.matchAll(/\s(?:src|href)="([^"]*)"/gu)].map((match) => match[1]);
    const manifestValues = JSON.stringify(JSON.parse(built.text('manifest.webmanifest')))
      .match(/"[^"]*"/gu)
      ?.map((value) => JSON.parse(value) as string);

    expect(references.sort()).toEqual(['manifest.webmanifest', 'page.css', 'page.js']);
    expect(built.text('page.css')).not.toMatch(/url\(|@import/u);
    expect(manifestValues?.filter((value) => URL.canParse(value))).toEqual([]);
  });

  it('names no outside address in its script except the legal links and the JSON Schema dialects that zod names but never fetches', () => {
    const addresses = new Set(
      built.text('page.js').match(/\b(?:https?|wss?):\/\/[a-z0-9.-]+\.[a-z]{2,}[^\s"'`]*/gu),
    );

    expect(
      [...addresses].filter((address) => new URL(address).host !== 'json-schema.org').sort(),
    ).toEqual(legalLinks);
  });

  it('carries in its own document the policy that the relay sends with every page file, except frame-ancestors, which a meta element cannot carry', () => {
    const relayDirectives = PAGE_CONTENT_SECURITY_POLICY.split('; ');

    expect(relayDirectives).toContain("frame-ancestors 'none'");
    expect(metaPolicy(built.text('index.html'))?.split('; ')).toEqual(
      relayDirectives.filter((directive) => !directive.startsWith('frame-ancestors ')),
    );
  });

  it("bundles zod's English messages and none of its other locales", () => {
    const zodLocales = join(packageRoot, 'node_modules', 'zod', 'v4', 'locales');
    const dutch = 'Ongeldige invoer';
    const english = 'Invalid input: expected';

    expect(readFileSync(join(zodLocales, 'nl.js'), 'utf8')).toContain(dutch);
    expect(readFileSync(join(zodLocales, 'en.js'), 'utf8')).toContain(english);
    expect(built.text('page.js')).toContain(english);
    expect(built.text('page.js')).not.toContain(dutch);
  });

  it('holds no absolute path of the checkout or of the directory it was built into', () => {
    const leaks = pageFiles.filter((file) => {
      const text = built.text(file);
      return text.includes(repositoryRoot) || text.includes(scratch);
    });

    expect(leaks).toEqual([]);
  });

  it('bundles beside its own source only zod, the relay and paired-phone protocol packages and the control contracts that the protocol, the terms and the stop answers need, which import nothing but zod', async () => {
    const { modules } = await bundlePageScript({
      entry: PAGE_SCRIPT_ENTRIES.page,
      scriptName: 'page.js',
    });

    expect(modules.filter((module) => !module.includes('/node_modules/zod/'))).toEqual([
      '../../control/dist/contracts/decision-material.js',
      '../../control/dist/contracts/emergency-answers.js',
      '../../control/dist/contracts/paired-phone.js',
      '../../control/dist/contracts/relay-wire.js',
      '../../harness/paired-phone-protocol/dist/base64url.js',
      '../../harness/paired-phone-protocol/dist/index.js',
      '../../harness/paired-phone-protocol/dist/messages.js',
      '../../harness/paired-phone-protocol/dist/pairing-code.js',
      '../../harness/relay-channel/dist/channel.js',
      '../../harness/relay-channel/dist/cpace.js',
      '../../harness/relay-channel/dist/elligator2.js',
      '../../harness/relay-channel/dist/index.js',
      '../../harness/relay-channel/dist/noise.js',
      '../../harness/relay-channel/dist/pairing-code-proof.js',
      '../../harness/relay-protocol/dist/index.js',
      '../../harness/relay-protocol/dist/protocol.js',
      'src/channel-socket.ts',
      'src/clock.ts',
      'src/index.ts',
      'src/notifications.ts',
      'src/page.ts',
      'src/paired-link.ts',
      'src/pairing.ts',
      'src/passkey.ts',
      'src/relay-socket.ts',
      'src/stored-pairing.ts',
      'src/terms.ts',
      'src/view.ts',
    ]);
  }, 60_000);

  it('ships the licence text of each third-party package it bundles', () => {
    const zodLicence = readFileSync(join(packageRoot, 'node_modules', 'zod', 'LICENSE'), 'utf8');

    expect(built.text('licenses.txt')).toContain(zodLicence.trim());
  });

  it('keeps only the English zod messages when esbuild names the zod module with a Windows path', () => {
    expect(
      englishZodLocale({
        importer: 'C:\\stendar\\node_modules\\zod\\v4\\classic\\external.js',
        paths: win32,
      }),
    ).toBe('C:\\stendar\\node_modules\\zod\\v4\\locales\\en.js');
  });
});
