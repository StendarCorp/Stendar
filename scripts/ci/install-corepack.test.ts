import { describe, expect, it } from 'vitest';

import { checkCorepackTarball } from './install-corepack.ts';

const emptySha512 =
  'sha512-z4PhNX7vuL3xVChQ1m2AB9Yg5AULVxXcg/SpIdNs6c5H0NE8XYXysP+DGNKHfuwvY7kxvUdBeoGlODJ6+SfaPg==';

describe('the pinned Corepack tarball check', () => {
  it('accepts a tarball whose sha512 matches the pinned integrity', () => {
    expect(() =>
      checkCorepackTarball({
        tarball: new Uint8Array(),
        pinned: { version: '0.36.0', integrity: emptySha512 },
      }),
    ).not.toThrow();
  });

  it('refuses a tarball whose sha512 differs from the pinned integrity', () => {
    expect(() =>
      checkCorepackTarball({
        tarball: new TextEncoder().encode('planted'),
        pinned: { version: '0.36.0', integrity: emptySha512 },
      }),
    ).toThrow(`not the ${emptySha512} that scripts/security/node-artifacts.json pins`);
  });
});
