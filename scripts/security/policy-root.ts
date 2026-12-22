import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { Schema } from 'effect';

const filename = Schema.String.check(Schema.isPattern(/^[^/]+$/));
const policyRoot = Schema.decodeUnknownSync(
  Schema.Struct({
    version: Schema.Literal(1),
    protectedPaths: Schema.Array(Schema.String),
    protectedInstructionFiles: Schema.Struct({
      basenames: Schema.Array(filename),
      directorySuffixes: Schema.Record(Schema.String, Schema.String),
    }),
  }),
)(JSON.parse(readFileSync(new URL('./policy-root.json', import.meta.url), 'utf8')));

const { basenames, directorySuffixes } = policyRoot.protectedInstructionFiles;
const instructionDirectories = Object.entries(directorySuffixes);

export function isPolicyRootPath(path: string): boolean {
  if (basenames.includes(posix.basename(path))) return true;
  if (
    instructionDirectories.some(
      ([root, suffix]) => path.startsWith(root + '/') && path.endsWith(suffix),
    )
  )
    return true;
  return policyRoot.protectedPaths.some((pattern) => {
    if (pattern.endsWith('/**')) {
      const root = pattern.slice(0, -3);
      if (path === root || path.startsWith(root + '/')) return true;
    }
    return posix.matchesGlob(path, pattern);
  });
}
