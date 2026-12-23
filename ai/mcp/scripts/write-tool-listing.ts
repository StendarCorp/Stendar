import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { toolListing } from '../src/server.js';

writeFileSync(
  join(import.meta.dirname, '..', 'dist', 'tool-listing.json'),
  JSON.stringify(toolListing()),
);
