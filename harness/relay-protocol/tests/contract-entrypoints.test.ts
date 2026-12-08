import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

import { traceModuleResolution } from '../../../tests/module-trace.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distUrl = pathToFileURL(resolve(packageRoot, 'dist')).href;

describe('relay protocol contract entrypoint', () => {
  it('resolves only its own built files and zod, and no Node builtin, so a browser page can import it', () => {
    const { resolutions } = traceModuleResolution({
      cwd: packageRoot,
      script:
        "const protocol = await import('@stendar/relay-protocol'); await protocol.hashRelayToken(protocol.createRelayToken());",
    });
    const resolvedUrls = resolutions.map(({ url }) => url);
    expect(resolvedUrls).toContain(`${distUrl}/index.js`);
    expect(resolvedUrls).toContain(`${distUrl}/protocol.js`);
    expect(
      resolvedUrls.filter(
        (url) => !url.startsWith(`${distUrl}/`) && !url.includes('/node_modules/zod/'),
      ),
    ).toEqual([]);
  }, 90_000);
});
