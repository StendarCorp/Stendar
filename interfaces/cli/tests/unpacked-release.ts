import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import {
  packagedAddons,
  releaseAddonDirectory,
  shippedFilesAt,
  shippedProgramPath,
  shippedReleaseEntries,
} from '@stendar/control/resources/packaged';

import type { ReleaseSource, ReleaseStamp } from '../src/integration/index.js';

export const shippedFixtureFiles: readonly string[] = shippedReleaseEntries.flatMap((entry) =>
  entry.kind === 'directory' ? [] : [entry.path],
);

export const fixtureAddonFile = `${releaseAddonDirectory}/${packagedAddons['peer-uid'].file}`;

export const releaseSourceAt = (input: {
  readonly root: string;
  readonly stamp: ReleaseStamp;
}): ReleaseSource => ({
  layout: {
    kind: 'release',
    program: path.join(input.root, shippedProgramPath),
    shipped: shippedFilesAt(input.root),
  },
  stamp: input.stamp,
});

export const unpackedReleaseTree = (input: {
  readonly root: string;
  readonly version: string;
  readonly omit?: readonly string[];
  readonly extras?: readonly string[];
}): string => {
  const omitted = new Set<string>(input.omit ?? []);
  const releaseRoot = path.join(input.root, `stendar-${input.version}`);
  rmSync(releaseRoot, { recursive: true, force: true });
  const write = (file: string, contents: string): void => {
    const target = path.join(releaseRoot, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, contents);
  };
  for (const entry of shippedReleaseEntries) {
    if (omitted.has(entry.path)) continue;
    if (entry.kind === 'directory') {
      mkdirSync(path.join(releaseRoot, entry.path), { recursive: true, mode: entry.mode });
      continue;
    }
    if (entry.kind === 'link') {
      mkdirSync(path.join(releaseRoot, path.dirname(entry.path)), { recursive: true });
      symlinkSync(entry.target, path.join(releaseRoot, entry.path));
      continue;
    }
    write(entry.path, `${entry.path} of ${input.version}\n`);
    chmodSync(path.join(releaseRoot, entry.path), entry.mode | 0o022);
  }
  if (!omitted.has(fixtureAddonFile)) {
    chmodSync(path.join(releaseRoot, path.dirname(fixtureAddonFile)), 0o777);
  }
  for (const extra of input.extras ?? []) write(extra, `${extra} of ${input.version}\n`);
  return releaseRoot;
};
