import { readFileSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Schema } from 'effect';

import { readVendored, vendoredPaths } from '../skills/refresh-pstack.ts';

const strings = Schema.Array(Schema.String);
const inventorySchema = Schema.Struct({
  generatedRoots: strings,
  vendoredRoots: strings,
  patchExtensions: strings,
  legalNames: strings,
  lockfileNames: strings,
  fixtureDirectories: strings,
  negativeInputSuffix: Schema.String,
  nontechnicalExtensions: strings,
  nontechnicalNames: strings,
  formats: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      extensions: strings,
      names: strings,
      scanner: Schema.String,
    }),
  ),
});

export type AuthoredFileClassification =
  | { readonly category: string; readonly format?: undefined; readonly scanner?: undefined }
  | { readonly category: string; readonly format: string; readonly scanner: string };

const inventory = Schema.decodeUnknownSync(inventorySchema)(
  JSON.parse(readFileSync(new URL('./authored-files.json', import.meta.url), 'utf8')),
);
export const authoredFormats = inventory.formats;
const pstackVendoredPaths: readonly string[] = vendoredPaths(
  readVendored(fileURLToPath(new URL('../..', import.meta.url))).manifest,
);

export function matchesRepositoryRoot(file: string, root: string): boolean {
  const normalized = root.replace(/\/$/, '');
  return file === normalized || file.startsWith(`${normalized}/`);
}

export function classifyAuthoredFilePath(file: string): AuthoredFileClassification {
  const name = basename(file);
  const extension = extname(file);
  if (inventory.generatedRoots.some((root) => file.startsWith(root))) {
    return { category: 'generated' };
  }
  if (
    inventory.vendoredRoots.some((root) => file.startsWith(root)) ||
    pstackVendoredPaths.some((root) => matchesRepositoryRoot(file, root))
  ) {
    return { category: 'vendored' };
  }
  if (inventory.patchExtensions.includes(extension)) return { category: 'patch' };
  if (inventory.legalNames.includes(name)) return { category: 'legal' };
  if (inventory.lockfileNames.includes(name)) return { category: 'lockfile' };
  const fixture = file.split('/').some((part) => inventory.fixtureDirectories.includes(part));
  if (fixture && file.endsWith(inventory.negativeInputSuffix)) {
    return { category: 'negative-input', format: 'raw-fixture', scanner: 'unsupported' };
  }
  const technicalName = file.endsWith('.example') ? file.slice(0, -'.example'.length) : file;
  const format = inventory.formats.find(
    (candidate) =>
      candidate.extensions.includes(extname(technicalName)) ||
      candidate.names.includes(basename(technicalName)) ||
      candidate.names.includes(technicalName),
  );
  if (format) {
    return {
      category: fixture ? 'authored-fixture' : 'authored',
      format: format.name,
      scanner: format.scanner,
    };
  }
  if (
    inventory.nontechnicalNames.includes(name) ||
    inventory.nontechnicalNames.includes(file) ||
    inventory.nontechnicalExtensions.includes(extension)
  ) {
    return { category: 'nontechnical' };
  }
  return { category: 'unclassified' };
}
