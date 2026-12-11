import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileTypeScript } from './compile-typescript.ts';
import { publishBuiltOutput } from './publish-built-output.ts';

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const stagingName = `dist-staging-${process.pid}-${randomBytes(6).toString('hex')}`;
const stagingDirectory = join(packageRoot, stagingName);
const destinationDirectory = join(packageRoot, 'dist');

rmSync(stagingDirectory, { recursive: true, force: true });
const compiled = compileTypeScript({ projectDirectory: packageRoot, outDirectory: stagingName });
if (compiled.kind === 'failed') {
  rmSync(stagingDirectory, { recursive: true, force: true });
  process.stderr.write(`${compiled.reason}\n`);
  process.exit(compiled.exitCode);
}

try {
  publishBuiltOutput(stagingDirectory, destinationDirectory);
} finally {
  rmSync(stagingDirectory, { recursive: true, force: true });
}
