#!/usr/bin/env node

import { runCredentialWriter } from '../integration/credential-writer.js';

runCredentialWriter().catch(() => {
  process.exitCode = 1;
});
