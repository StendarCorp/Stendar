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
  return { root, output, notices };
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

  it('cover Markdown mirrors of built documentation and flag unrelated text assets', () => {
    const failures = siteFileFailures([
      'index.html',
      'index.md',
      'guides/mcp/index.html',
      'guides/mcp.md',
      'llms.txt',
      'robots.txt',
      '.well-known/security.txt',
      'AGENTS.md',
      'guides/notes.txt',
    ]);

    expect(failures).toHaveLength(2);
    expect(failures[0]).toMatch(/^AGENTS\.md /u);
    expect(failures[1]).toMatch(/^guides\/notes\.txt /u);
  });

  it('require the built logo to match the first-party asset in the licence record', () => {
    const { root, output, notices } = builtSite('## framework - 1.0.0 (MIT)\n', {
      'stendar-logo.png': 'other bytes',
    });
    const message = 'stendar-logo.png must match the licensed file at .github/stendar-logo.png';
    write(join(root, '.github/stendar-logo.png'), 'first-party logo bytes');
    expect(notices).toThrow('stendar-logo.png is in the built site, but no bundler licence list');
    write(
      join(root, 'scripts/open-source/asset-licenses.json'),
      JSON.stringify({
        '.github/stendar-logo.png': {
          source: 'Stendar Corp.',
          license: 'LicenseRef-Stendar-Marks',
          text: ['Stendar logo licence'],
        },
      }),
    );
    expect(notices).toThrow(message);
    write(join(output, 'stendar-logo.png'), 'first-party logo bytes');
    expect(notices).not.toThrow();
  });

  const recordFirstPartyFiles = (root: string, files: Record<string, string>) => {
    for (const [source, bytes] of Object.entries(files)) write(join(root, source), bytes);
    write(
      join(root, 'scripts/open-source/asset-licenses.json'),
      JSON.stringify(
        Object.fromEntries(
          Object.keys(files).map((source) => [
            source,
            {
              source: 'Stendar Corp.',
              license: 'LicenseRef-Stendar-Marks',
              text: ['Stendar asset licence'],
            },
          ]),
        ),
      ),
    );
  };

  it('accept a built link preview image that matches its recorded first-party source', () => {
    const { root, notices } = builtSite('## framework - 1.0.0 (MIT)\n', {
      'social-card.png': 'preview image bytes',
    });
    recordFirstPartyFiles(root, { 'docs/public/social-card.png': 'preview image bytes' });

    expect(notices).not.toThrow();
  });

  it('fail the build for a built link preview image that differs from its recorded source', () => {
    const { root, notices } = builtSite('## framework - 1.0.0 (MIT)\n', {
      'social-card.png': 'changed preview bytes',
    });
    recordFirstPartyFiles(root, { 'docs/public/social-card.png': 'preview image bytes' });

    expect(notices).toThrow(
      'social-card.png must match the licensed file at docs/public/social-card.png',
    );
  });

  it('fail the build for a built image that no recorded asset names', () => {
    const { root, notices } = builtSite('## framework - 1.0.0 (MIT)\n', {
      'banner.png': 'banner bytes',
    });
    recordFirstPartyFiles(root, { 'apps/phone-page/public/icon.png': 'banner bytes' });

    expect(notices).toThrow(
      'banner.png is in the built site, but no bundler licence list or recorded package in scripts/open-source/site-notices.ts covers it; record the package that writes it',
    );
  });

  it('accept a built image that matches a newly recorded asset of the same name, with no second list to update', () => {
    const { root, notices } = builtSite('## framework - 1.0.0 (MIT)\n', {
      'banner.png': 'banner bytes',
    });
    recordFirstPartyFiles(root, { 'docs/public/banner.png': 'banner bytes' });

    expect(notices).not.toThrow();
  });

  it('fail the build for a built image whose bytes differ from a recorded asset of the same name that the site does not use', () => {
    const { root, notices } = builtSite('## framework - 1.0.0 (MIT)\n', {
      'banner.png': 'site banner bytes',
    });
    recordFirstPartyFiles(root, { 'apps/phone-page/public/banner.png': 'phone banner bytes' });

    expect(notices).toThrow(
      'banner.png must match the licensed file at apps/phone-page/public/banner.png',
    );
  });

  it('fail the build for a built image whose name two recorded assets share', () => {
    const { root, notices } = builtSite('## framework - 1.0.0 (MIT)\n', {
      'banner.png': 'banner bytes',
    });
    recordFirstPartyFiles(root, {
      'docs/public/banner.png': 'banner bytes',
      'apps/phone-page/public/banner.png': 'banner bytes',
    });

    expect(notices).toThrow(
      'banner.png has the name of more than one recorded asset, docs/public/banner.png and apps/phone-page/public/banner.png; rename one of them',
    );
  });

  it('check a built image in a folder as an unrecorded file even when a recorded asset has its name', () => {
    const { root, notices } = builtSite('## framework - 1.0.0 (MIT)\n', {
      'img/banner.png': 'banner bytes',
    });
    recordFirstPartyFiles(root, { 'docs/public/banner.png': 'banner bytes' });

    expect(notices).toThrow('img/banner.png is in the built site, but no bundler licence list');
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
