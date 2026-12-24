import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';

fs.realpath = new Proxy(fs.realpath, {
  apply: () => Promise.reject(new Error('unreadable')),
});
syncBuiltinESMExports();
