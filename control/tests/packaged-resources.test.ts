import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  packagedAddonPath,
  packagedText,
  packagedTextKeys,
  packagedTexts,
  programLayout,
} from '../src/resources/packaged.js';

const checkoutRoot = path.resolve(import.meta.dirname, '../..');

const releaseOnlyKeys = packagedTextKeys.filter(
  (key) => packagedTexts[key].kind === 'release-only',
);

describe('the packaged resources of a build that ships its files', () => {
  it('runs from the files of this checkout rather than from a release executable', () => {
    expect(programLayout).toEqual({ kind: 'source', root: checkoutRoot });
  });

  it.each(releaseOnlyKeys)('reads no %s, which only a release carries', (key) => {
    expect(packagedText(key)).toBeUndefined();
  });

  it('resolves the account check addon to the file the local-runtime build writes here', () => {
    expect(packagedAddonPath('peer-uid')).toBe(
      path.join(checkoutRoot, 'apps/local-runtime/dist/native/peer-uid.node'),
    );
  });

  it('resolves no database addon, so the library finds the binding its own build wrote', () => {
    expect(packagedAddonPath('better-sqlite3')).toBeUndefined();
  });
});
