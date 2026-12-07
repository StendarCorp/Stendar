import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

import { traceModuleResolution } from '../../../tests/module-trace.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const domainEnvelopesUrl = pathToFileURL(
  resolve(packageRoot, '../../control/dist/contracts/domain-envelopes.js'),
).href;

describe('client protocol package entrypoint', () => {
  it('imports control through the domain-envelope contract entrypoint and loads no legacy package', () => {
    const { resolutions } = traceModuleResolution({
      cwd: packageRoot,
      script: 'await import("@stendar/client-protocol");',
    });
    const traced = resolutions.flatMap(({ specifier, url }) => [specifier, url]);
    expect(
      resolutions.some(
        ({ specifier, url }) =>
          specifier === '@stendar/control/contracts/domain-envelopes' && url === domainEnvelopesUrl,
      ),
    ).toBe(true);
    expect(traced.filter((name) => name.includes('/harness/control-plane/'))).toEqual([]);
    expect(traced.filter((name) => name.includes('/apps/local-runtime/'))).toEqual([]);
  }, 90_000);
});
