import { posix } from 'node:path';
import policyRoot from './policy-root.json' with { type: 'json' };

export function isPolicyRootPath(path: string): boolean {
  return policyRoot.protectedPaths.some((pattern) => {
    if (pattern.endsWith('/**')) {
      const root = pattern.slice(0, -3);
      if (path === root || path.startsWith(root + '/')) return true;
    }
    return posix.matchesGlob(path, pattern);
  });
}
