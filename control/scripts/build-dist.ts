import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileTypeScript } from './compile-typescript.ts';
import { publishBuiltOutput } from './publish-built-output.ts';

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const stagingName = `dist-staging-${process.pid}-${randomBytes(6).toString('hex')}`;
const stagingDirectory = join(packageRoot, stagingName);
const destinationDirectory = join(packageRoot, 'dist');

rmSync(stagingDirectory, { recursive: true, force: true });
const compiled = compileTypeScript(packageRoot, stagingName);
if (compiled.status !== 0) {
  rmSync(stagingDirectory, { recursive: true, force: true });
  if (compiled.error) process.stderr.write(`${compiled.error.message}\n`);
  process.exit(compiled.status === null ? 1 : compiled.status);
}

try {
  const passwordList = join(packageRoot, 'src/identity/common-passwords.password-list');
  mkdirSync(join(stagingDirectory, 'identity'), { recursive: true });
  copyFileSync(passwordList, join(stagingDirectory, 'identity/common-passwords.password-list'));
  publishBuiltOutput(stagingDirectory, destinationDirectory);
} finally {
  rmSync(stagingDirectory, { recursive: true, force: true });
}
