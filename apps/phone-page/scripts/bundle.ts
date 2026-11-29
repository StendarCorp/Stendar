import path, { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, type Plugin } from 'esbuild';

export const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const zodModule = /[\\/]node_modules[\\/]zod[\\/]/u;

export interface LocaleImport {
  readonly importer: string;
  readonly paths?: Pick<typeof path, 'dirname' | 'resolve'>;
}

export const englishZodLocale = ({ importer, paths = path }: LocaleImport): string | undefined =>
  zodModule.test(importer)
    ? paths.resolve(paths.dirname(importer), '..', 'locales', 'en.js')
    : undefined;

const englishZodMessagesOnly: Plugin = {
  name: 'english-zod-messages-only',
  setup: (bundler) => {
    bundler.onResolve({ filter: /^\.\.\/locales\/index\.js$/ }, (target) => {
      const english = englishZodLocale({ importer: target.importer });
      return english === undefined ? undefined : { path: english };
    });
  },
};

export interface PageBundle {
  readonly script: Uint8Array;
  readonly modules: readonly string[];
}

export const bundlePageScript = async (scriptName: string): Promise<PageBundle> => {
  const bundled = await build({
    absWorkingDir: packageRoot,
    entryPoints: ['src/index.ts'],
    outfile: scriptName,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    legalComments: 'none',
    metafile: true,
    plugins: [englishZodMessagesOnly],
    write: false,
    logLevel: 'warning',
  });
  const [script] = bundled.outputFiles;
  if (script === undefined || bundled.outputFiles.length !== 1) {
    throw new Error('esbuild must write exactly one page script');
  }
  return { script: script.contents, modules: Object.keys(bundled.metafile.inputs).sort() };
};
