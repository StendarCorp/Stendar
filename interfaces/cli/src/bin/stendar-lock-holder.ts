#!/usr/bin/env node

import { runServiceLockHelper } from '@stendar/client-protocol/lock-helper';

runServiceLockHelper(process.argv.slice(2)).catch(() => {
  process.exitCode = 1;
});
