import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { toolListing } from '../dist/server.js';

writeFileSync(
  join(import.meta.dirname, '..', 'dist', 'tool-listing.json'),
  JSON.stringify(toolListing()),
);
