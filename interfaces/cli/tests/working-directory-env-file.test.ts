import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

const builtCli = fileURLToPath(new URL('../dist/bin/stendar.js', import.meta.url));
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const layoutPart = (stdout: string): Record<string, unknown> | undefined => {
  const envelope: unknown = JSON.parse(stdout.split('\n')[0] ?? '');
  if (!isRecord(envelope) || !isRecord(envelope.result) || !Array.isArray(envelope.result.parts)) {
    throw new Error('stdout is not a doctor report envelope');
  }
  return envelope.result.parts.filter(isRecord).find((part) => part.kind === 'layout');
};

describe('built stendar CLI working directory', () => {
  it('ignores a .env file that names another state directory, so doctor reports the default layout', () => {
    const root = mkdtempSync(join(tmpdir(), 'stendar-cli-env-file-'));
    roots.push(root);
    const otherState = join(root, 'other-state');
    mkdirSync(otherState);
    writeFileSync(join(root, '.env'), `STENDAR_LOCAL_RUNTIME_STATE_DIR=${otherState}\n`);

    const result = spawnSync(process.execPath, [builtCli, 'doctor'], {
      cwd: root,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: root },
      timeout: 30_000,
    });

    expect(result.error).toBeUndefined();
    expect(layoutPart(result.stdout)).toEqual({
      kind: 'layout',
      state: 'default',
      cause: 'layout_default',
      needsAction: false,
    });
  }, 60_000);
});
