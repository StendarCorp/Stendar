import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

import { traceModuleResolution } from '../../../tests/module-trace.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distUrl = pathToFileURL(resolve(packageRoot, 'dist')).href;
const controlContractsUrl = pathToFileURL(
  resolve(packageRoot, '../../control/dist/contracts'),
).href;

describe('paired-phone protocol contract entrypoint', () => {
  it("resolves only its own built files, the relay protocol, control's zod-only contract files and zod, and no Node builtin, so a browser page can import it", () => {
    const { resolutions } = traceModuleResolution({
      cwd: packageRoot,
      script:
        "const protocol = await import('@stendar/paired-phone-protocol'); protocol.parsePhoneRequest('{}');",
    });
    const resolvedUrls = resolutions.map(({ url }) => url);
    expect(resolvedUrls).toContain(`${distUrl}/index.js`);
    expect(
      [
        ...new Set(
          resolvedUrls.filter(
            (url) =>
              !url.startsWith(`${distUrl}/`) &&
              !url.includes('/harness/relay-protocol/dist/') &&
              !url.includes('/node_modules/zod/'),
          ),
        ),
      ].toSorted(),
    ).toEqual([
      `${controlContractsUrl}/decision-material.js`,
      `${controlContractsUrl}/paired-phone.js`,
      `${controlContractsUrl}/relay-wire.js`,
    ]);
  }, 90_000);
});
