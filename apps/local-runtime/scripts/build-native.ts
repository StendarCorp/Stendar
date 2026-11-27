import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const source = path.join(packageRoot, 'src', 'adapters', 'peer-uid.c');
const output = path.join(packageRoot, 'dist', 'native', 'peer-uid.node');
const headers = path.join(path.dirname(path.dirname(process.execPath)), 'include', 'node');

if (process.platform !== 'linux') {
  rmSync(output, { force: true });
  process.exit(0);
}
if (!existsSync(path.join(headers, 'node_api.h'))) {
  console.error(
    `peer-uid: Node's headers are missing at ${headers}. Use a Node.js distribution that ships include/node to build the system-service account check.`,
  );
  process.exit(1);
}
mkdirSync(path.dirname(output), { recursive: true });
execFileSync(
  process.env.CC ?? 'cc',
  ['-shared', '-fPIC', '-O2', '-Wall', '-Wextra', '-Werror', '-I', headers, '-o', output, source],
  { stdio: 'inherit' },
);
