import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, posix } from 'node:path';

import { Schema } from 'effect';

import {
  type JsonRecord,
  licenseTexts,
  packageFiles,
  readAssetRecord,
  slashRelative,
} from './check-licenses.ts';

export const siteNoticesFile = 'third-party-notices.txt';
export const viteLicenseFile = 'bundled-licenses.md';

const separator = '='.repeat(80);

export interface BundledPackage {
  readonly name: string;
  readonly version: string;
  readonly license: string;
}

export interface SiteComponent {
  readonly name: string;
  readonly version: string;
  readonly license?: string | undefined;
  readonly directory?: string;
  readonly failure?: undefined;
}

export type ResolvedPackage =
  | SiteComponent
  | { readonly name: string | undefined; readonly failure: string };

const installedManifest = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  license: Schema.optionalKey(Schema.String),
});

type PackageNotice =
  | { readonly failure: string }
  | { readonly failure?: undefined; readonly section: string };

export const copiedSiteFiles = [
  {
    pattern: /^pagefind\//u,
    packages: [
      ['@astrojs/starlight', 'pagefind'],
      ['@astrojs/starlight', '@pagefind/default-ui'],
    ],
  },
  {
    pattern: /^_astro\/ec\.[^/]+\.(?:css|js)$/u,
    packages: [
      [
        '@astrojs/starlight',
        'astro-expressive-code',
        'rehype-expressive-code',
        'expressive-code',
        '@expressive-code/core',
      ],
      [
        '@astrojs/starlight',
        'astro-expressive-code',
        'rehype-expressive-code',
        'expressive-code',
        '@expressive-code/plugin-frames',
      ],
      [
        '@astrojs/starlight',
        'astro-expressive-code',
        'rehype-expressive-code',
        'expressive-code',
        '@expressive-code/plugin-text-markers',
      ],
    ],
  },
  {
    pattern: /\.html$/u,
    packages: [
      [
        '@astrojs/starlight',
        'astro-expressive-code',
        'rehype-expressive-code',
        'expressive-code',
        '@expressive-code/plugin-shiki',
        'shiki',
        '@shikijs/themes',
      ],
    ],
  },
];

const bundledSiteFile = /^_astro\/[^/]+\.(?:css|js)$/u;
const ownSiteFile = /^(?:[^/]+\/)*[^/]+\.(?:html|xml)$/u;
const docsMetadataFile = /^(?:llms|robots)\.txt$/u;

function recordedAssetsByName(assets: JsonRecord): Map<string, string[]> {
  const byName = new Map<string, string[]>();
  for (const source of Object.keys(assets)) {
    const name = posix.basename(source);
    byName.set(name, [...(byName.get(name) ?? []), source]);
  }
  return byName;
}

export const licenseTextSources = new Map([['@pagefind/default-ui', 'pagefind']]);

export function bundledPackages(markdown: string): BundledPackage[] {
  return [...markdown.matchAll(/^## (\S+) - (\S+) \(([^)\n]+)\)$/gmu)].map(
    ([, name = '', version = '', license = '']) => ({ name, version, license }),
  );
}

const storeName = (name: string): string => name.replace('/', '+');

export function storeDirectory(
  repositoryRoot: string,
  name: string,
  version: string,
): string | undefined {
  const store = join(repositoryRoot, 'node_modules', '.pnpm');
  const prefix = `${storeName(name)}@${version}`;
  return readdirSync(store)
    .filter((entry) => entry === prefix || entry.startsWith(`${prefix}_`))
    .map((entry) => join(store, entry, 'node_modules', name))
    .find((directory) => existsSync(join(directory, 'package.json')));
}

const dependencyDirectory = (from: string, name: string): string | undefined => {
  for (let directory = from; dirname(directory) !== directory; directory = dirname(directory)) {
    if (basename(directory) === 'node_modules') continue;
    const candidate = join(directory, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate);
  }
  return undefined;
};

export function resolvedPackage(siteRoot: string, chain: readonly string[]): ResolvedPackage {
  let directory: string | undefined = siteRoot;
  for (const name of chain) {
    directory = dependencyDirectory(directory, name);
    if (directory === undefined)
      return { name: chain.at(-1), failure: `${chain.join(' > ')} is not installed` };
  }
  const manifest = Schema.decodeUnknownSync(installedManifest)(
    JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')),
  );
  return { name: manifest.name, version: manifest.version, license: manifest.license, directory };
}

export function siteFileFailures(files: readonly string[]): string[] {
  const outputs = new Set(files);
  return files
    .filter(
      (file) =>
        file !== siteNoticesFile &&
        file !== viteLicenseFile &&
        !bundledSiteFile.test(file) &&
        !ownSiteFile.test(file) &&
        !docsMetadataFile.test(file) &&
        !(
          file.endsWith('.md') &&
          outputs.has(file === 'index.md' ? 'index.html' : file.replace(/\.md$/u, '/index.html'))
        ) &&
        !copiedSiteFiles.some(({ pattern }) => pattern.test(file)),
    )
    .map(
      (file) =>
        `${file} is in the built site, but no bundler licence list or recorded package in scripts/open-source/site-notices.ts covers it; record the package that writes it`,
    );
}

const packageNotice = ({
  repositoryRoot,
  name,
  version,
  license,
  directory: known,
}: SiteComponent & { readonly repositoryRoot: string }): PackageNotice => {
  const directory = known ?? storeDirectory(repositoryRoot, name, version);
  if (directory === undefined) {
    return { failure: `${name}@${version} ships in the built site, but it is not installed` };
  }
  const own = licenseTexts(packageFiles(directory));
  const source = licenseTextSources.get(name);
  const sourceDirectory =
    source === undefined ? undefined : dependencyDirectory(dirname(directory), source);
  const texts =
    own.length > 0 || sourceDirectory === undefined
      ? own
      : licenseTexts(packageFiles(sourceDirectory));
  if (texts.length === 0) {
    return {
      failure: `${name}@${version} ships in the built site without a licence text; use a version that ships one, or record the project licence that covers it in scripts/open-source/site-notices.ts`,
    };
  }
  return {
    section: [
      separator,
      `Component: ${name} ${version}`,
      `License: ${license ?? 'see the text below'}`,
      '',
      ...texts,
      '',
    ].join('\n'),
  };
};

const listedFiles = (root: string): string[] =>
  readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => slashRelative({ from: root, to: join(entry.parentPath, entry.name) }));

export function writeSiteNotices({
  repositoryRoot,
  siteRoot,
  outputDirectory,
  siteName,
}: {
  readonly repositoryRoot: string;
  readonly siteRoot: string;
  readonly outputDirectory: string;
  readonly siteName: string;
}): void {
  const viteFile = join(outputDirectory, viteLicenseFile);
  const bundled = existsSync(viteFile) ? bundledPackages(readFileSync(viteFile, 'utf8')) : [];
  const files = listedFiles(outputDirectory);
  const firstPartySiteFiles = recordedAssetsByName(readAssetRecord(repositoryRoot));
  const firstPartyFailures = files.flatMap((file) => {
    const sources = firstPartySiteFiles.get(file) ?? [];
    const [source, ...others] = sources;
    if (source === undefined) return [];
    if (others.length > 0)
      return [
        `${file} has the name of more than one recorded asset, ${sources.join(' and ')}; rename one of them`,
      ];
    return readFileSync(join(outputDirectory, file)).equals(
      readFileSync(join(repositoryRoot, source)),
    )
      ? []
      : [`${file} must match the licensed file at ${source}`];
  });
  const copied = copiedSiteFiles
    .filter(({ pattern }) => files.some((file) => pattern.test(file)))
    .flatMap(({ packages }) => packages.map((chain) => resolvedPackage(siteRoot, chain)));
  const failures = [
    ...(bundled.length === 0 && files.some((file) => bundledSiteFile.test(file))
      ? [
          `the bundler wrote no licence list ${viteLicenseFile} for the bundled site code; set vite.build.license to { fileName: viteLicenseFile } in the site's Astro config`,
        ]
      : []),
    ...firstPartyFailures,
    ...siteFileFailures(files.filter((file) => !firstPartySiteFiles.has(file))),
    ...copied.flatMap(({ failure }) => (failure === undefined ? [] : [failure])),
  ];
  const components = new Map<string, SiteComponent>();
  for (const component of [
    ...bundled,
    ...copied.filter((resolved): resolved is SiteComponent => resolved.failure === undefined),
  ]) {
    const key = `${component.name} ${component.version}`;
    components.set(key, { ...components.get(key), ...component });
  }
  const sections: string[] = [];
  for (const key of [...components.keys()].sort()) {
    const component = components.get(key);
    if (component === undefined) continue;
    const notice = packageNotice({ repositoryRoot, ...component });
    if (notice.failure !== undefined) failures.push(notice.failure);
    else sections.push(notice.section);
  }
  if (failures.length > 0) {
    throw new Error(`The site's third-party notices are incomplete:\n${failures.join('\n')}`);
  }
  rmSync(viteFile, { force: true });
  writeFileSync(
    join(outputDirectory, siteNoticesFile),
    [
      `Third-party notices for ${siteName}`,
      '',
      'This site includes the third-party software listed below. Each section names one component, its declared license, and its license text.',
      '',
      ...sections,
    ].join('\n'),
  );
}
