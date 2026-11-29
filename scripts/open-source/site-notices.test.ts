import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, win32 } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { licenseTexts, slashRelative } from './check-licenses.ts';
import { bundledPackages, siteFileFailures, writeSiteNotices } from './site-notices.ts';

const scratch: string[] = [];

afterEach(() => {
  for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

const storePackage = (
  root: string,
  name: string,
  version: string,
  files: Record<string, string>,
) => {
  const directory = join(root, 'node_modules/.pnpm', `${name}@${version}`, 'node_modules', name);
  write(join(directory, 'package.json'), JSON.stringify({ name, version, license: 'MIT' }));
  for (const [file, text] of Object.entries(files)) write(join(directory, file), text);
};

const builtSite = (bundled: string, extra: Record<string, string> = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'stendar-site-notices-'));
  scratch.push(root);
  storePackage(root, 'framework', '1.0.0', { LICENSE: 'framework license text\n' });
  storePackage(root, 'bare', '2.0.0', {});
  const output = join(root, 'site/dist');
  write(join(output, '_astro/page.js'), '');
  write(join(output, 'bundled-licenses.md'), bundled);
  for (const [file, text] of Object.entries(extra)) write(join(output, file), text);
  const notices = () =>
    writeSiteNotices({
      repositoryRoot: root,
      siteRoot: join(root, 'site'),
      outputDirectory: output,
      siteName: 'a test site',
    });
  return { output, notices };
};

describe('site third-party notices', () => {
  it('read each package that the bundler lists', () => {
    expect(
      bundledPackages('# Licenses\n\n## @scope/a - 1.2.3 (MIT)\n\ntext\n\n## b - 4.0.0 (ISC)\n'),
    ).toEqual([
      { name: '@scope/a', version: '1.2.3', license: 'MIT' },
      { name: 'b', version: '4.0.0', license: 'ISC' },
    ]);
  });

  it('write the licence text of each bundled package and drop the bundler list', () => {
    const { output, notices } = builtSite('## framework - 1.0.0 (MIT)\n');
    notices();

    expect(readFileSync(join(output, 'third-party-notices.txt'), 'utf8')).toContain(
      'Component: framework 1.0.0\nLicense: MIT\n\nframework license text',
    );
    expect(() => readFileSync(join(output, 'bundled-licenses.md'))).toThrow();
  });

  it('fail the build for a bundled package without a licence text', () => {
    const { notices } = builtSite('## bare - 2.0.0 (MIT)\n');

    expect(notices).toThrow(
      'bare@2.0.0 ships in the built site without a licence text; use a version that ships one, or record the project licence that covers it in scripts/open-source/site-notices.ts',
    );
  });

  it('fail the build when the bundler wrote no licence list for bundled code', () => {
    const { notices } = builtSite('');

    expect(notices).toThrow('the bundler wrote no licence list bundled-licenses.md');
  });

  it('name a built file that no licence list or recorded package covers, such as a font', () => {
    expect(
      siteFileFailures([
        'index.html',
        '_astro/page.js',
        'pagefind/pagefind.js',
        'fonts/inter.woff2',
      ]),
    ).toEqual([
      'fonts/inter.woff2 is in the built site, but no bundler licence list or recorded package in scripts/open-source/site-notices.ts covers it; record the package that writes it',
    ]);
  });

  it('cover the same built files when Windows lists them with backslashes', () => {
    const root = 'C:\\s\\stendar\\docs\\dist';
    const files = [
      'index.html',
      '_astro\\common.DVhvUDfR.css',
      '_astro\\ec.3a1b2c.js',
      'pagefind\\pagefind-ui.js',
      'pagefind\\pagefind-component-ui.css',
    ].map((file) => slashRelative({ from: root, to: win32.join(root, file), paths: win32 }));

    expect(siteFileFailures(files)).toEqual([]);
  });

  it('keep the heading of a licence in a folder when Windows lists it with backslashes', () => {
    const root = mkdtempSync(join(tmpdir(), 'stendar-site-notices-'));
    scratch.push(root);
    const nested = join(root, 'LICENSE', 'LICENSE-ripgrep');
    write(nested, 'ripgrep licence text');

    expect(
      licenseTexts([
        {
          name: 'LICENSE-ripgrep',
          path: nested,
          relativePath: slashRelative({
            from: 'C:\\pkg',
            to: 'C:\\pkg\\LICENSE\\LICENSE-ripgrep',
            paths: win32,
          }),
        },
      ]),
    ).toEqual(['LICENSE/LICENSE-ripgrep:\n\nripgrep licence text']);
  });
});
