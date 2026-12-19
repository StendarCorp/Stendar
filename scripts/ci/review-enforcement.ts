import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const enforcementFile = 'scripts/ci/review-enforcement.json';

export type Enforcement = 'advisory' | 'enforced';

export function readEnforcement(cwd: string): Enforcement {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(cwd, enforcementFile), 'utf8'));
  } catch {
    throw new Error(
      `${enforcementFile} could not be read as JSON, so review enforcement is unknown`,
    );
  }
  const keys =
    typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? Object.keys(parsed).sort()
      : [];
  const { version, mode } =
    keys.join() === 'mode,version' ? (parsed as Record<string, unknown>) : {};
  if (version !== 1 || (mode !== 'advisory' && mode !== 'enforced'))
    throw new Error(
      `${enforcementFile} must hold only version 1 and a mode of advisory or enforced, so review enforcement is unknown`,
    );
  return mode;
}
