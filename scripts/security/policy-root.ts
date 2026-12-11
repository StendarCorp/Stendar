import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { Schema } from 'effect';

const policyRoot = Schema.decodeUnknownSync(
  Schema.Struct({ version: Schema.Literal(1), protectedPaths: Schema.Array(Schema.String) }),
)(JSON.parse(readFileSync(new URL('./policy-root.json', import.meta.url), 'utf8')));

export function isPolicyRootPath(path: string): boolean {
  return policyRoot.protectedPaths.some((pattern) => {
    if (pattern.endsWith('/**')) {
      const root = pattern.slice(0, -3);
      if (path === root || path.startsWith(root + '/')) return true;
    }
    return posix.matchesGlob(path, pattern);
  });
}
