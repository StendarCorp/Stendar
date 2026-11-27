import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function publishBuiltOutput(stagingDirectory: string, destinationDirectory: string): void {
  for (const relativePath of relativeFiles(stagingDirectory)) {
    const target = join(destinationDirectory, relativePath);
    mkdirSync(dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      copyFileSync(join(stagingDirectory, relativePath), temporary);
      renameSync(temporary, target);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  }
}

function relativeFiles(directory: string, prefix = ''): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(join(directory, prefix), { withFileTypes: true })) {
    const relativePath = prefix === '' ? entry.name : join(prefix, entry.name);
    if (entry.isDirectory()) files.push(...relativeFiles(directory, relativePath));
    else if (entry.isFile()) files.push(relativePath);
  }
  return files;
}
