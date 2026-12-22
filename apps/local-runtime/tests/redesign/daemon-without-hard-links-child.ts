import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const linksBeforeRefusal = Number(process.argv[2]);
const { linkSync } = fs;
let links = 0;

fs.linkSync = (from, to) => {
  links += 1;
  if (links <= linksBeforeRefusal) {
    linkSync(from, to);
    return;
  }
  throw Object.assign(new Error('EPERM: operation not permitted, link'), {
    code: 'EPERM',
    syscall: 'link',
  });
};
syncBuiltinESMExports();

const { runExecutableEntry } = await import('../../src/composition/executable-entry.js');
process.exitCode = await runExecutableEntry();
