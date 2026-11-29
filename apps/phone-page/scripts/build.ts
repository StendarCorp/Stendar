import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { PAGE_CONTENT_SECURITY_POLICY } from '@stendar/relay';
import { z } from 'zod';

import { PAGE_FILES, pageDocument, pageManifest } from '../src/document.js';
import { pageStylesheet } from '../src/style.js';
import { PAGE_SCRIPT_ENTRIES, bundlePageScript, packageRoot } from './bundle.js';

const output = resolve(process.argv[2] ?? join(packageRoot, 'dist'));
const page = join(output, 'page');

const sha256Hex = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex');

const pageScript = await bundlePageScript({
  entry: PAGE_SCRIPT_ENTRIES.page,
  scriptName: PAGE_FILES.script,
});
const serviceWorker = await bundlePageScript({
  entry: PAGE_SCRIPT_ENTRIES.serviceWorker,
  scriptName: PAGE_FILES.serviceWorker,
});
const modules = [...new Set([...pageScript.modules, ...serviceWorker.modules])];

const zodLocale = /\/node_modules\/zod\/.*\/locales\/([^/]+)\.js$/u;
const bundledLocales = modules.flatMap((input) => {
  const locale = zodLocale.exec(input)?.[1];
  return locale === undefined ? [] : [locale];
});
if (bundledLocales.join() !== 'en') {
  throw new Error(
    `the page must bundle only zod's English locale, but it bundles ${bundledLocales.join(', ')}. Point the english-zod-messages-only plugin at the file through which zod now imports its locales.`,
  );
}

const PackageManifestSchema = z.object({ name: z.string(), version: z.string() });
const thirdPartyPackage = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//u;
const bundledPackageDirectories = [
  ...new Set(
    modules.flatMap((input) => {
      const directory = thirdPartyPackage.exec(input)?.[1];
      return directory === undefined ? [] : [resolve(packageRoot, directory)];
    }),
  ),
];

const licenceEntries = await Promise.all(
  bundledPackageDirectories.map(async (directory) => {
    const { name, version } = PackageManifestSchema.parse(
      JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')),
    );
    const licence = await readFile(join(directory, 'LICENSE'), 'utf8');
    return { title: `${name} ${version}`, licence: licence.trim() };
  }),
);

const licences = [
  'The Stendar phone page is licensed under the GNU Affero General Public License, version 3 only.',
  '',
  'It bundles these third-party packages under their own licences.',
  ...licenceEntries
    .sort((left, right) => (left.title < right.title ? -1 : 1))
    .flatMap((entry) => ['', entry.title, '', entry.licence]),
  '',
].join('\n');

const files: Readonly<Record<string, string | Uint8Array>> = {
  [PAGE_FILES.document]: pageDocument(PAGE_CONTENT_SECURITY_POLICY),
  [PAGE_FILES.script]: pageScript.script,
  [PAGE_FILES.serviceWorker]: serviceWorker.script,
  [PAGE_FILES.style]: pageStylesheet(),
  [PAGE_FILES.manifest]: pageManifest(),
  [PAGE_FILES.licences]: licences,
};

for (const file of [PAGE_FILES.document, PAGE_FILES.style]) {
  if (/<!--|\/\*|\*\//u.test(String(files[file]))) {
    throw new Error(`${file} must hold no comment, because no comment check reads built pages`);
  }
}

await rm(output, { recursive: true, force: true });
await mkdir(page, { recursive: true });
for (const [name, contents] of Object.entries(files)) await writeFile(join(page, name), contents);

const names = (await readdir(page)).sort();
const listing = (
  await Promise.all(
    names.map(async (name) => `${sha256Hex(await readFile(join(page, name)))}  ./${name}\n`),
  )
).join('');
const pageSha256 = sha256Hex(listing);
await writeFile(join(output, 'page.sha256'), `${pageSha256}\n`);
process.stdout.write(`phone page SHA-256 ${pageSha256}\n`);
