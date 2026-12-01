import { fileURLToPath, pathToFileURL } from 'node:url';

import astroPackage from 'astro/package.json' with { type: 'json' };

const astroCli = fileURLToPath(
  new URL(astroPackage.bin.astro, import.meta.resolve('astro/package.json')),
);

process.env.ASTRO_TELEMETRY_DISABLED = '1';
process.argv[1] = astroCli;
await import(pathToFileURL(astroCli).href);
