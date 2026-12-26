import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
import { loadedBeforeTheToolList } from '../../../tests/mcp-start.js';
import { matching } from '../../../tests/matchers.js';

const builtReleaseLauncher = fileURLToPath(
  new URL('../dist/release/release-launcher.js', import.meta.url),
);

it('the release program answers as stendar-mcp-stdio after loading less than 100 kB of its own code', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'stendar-release-mcp-start-'));
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  const launcher = path.join(directory, 'stendar-mcp-stdio');
  symlinkSync(builtReleaseLauncher, launcher);

  const started = await loadedBeforeTheToolList(launcher, { RUN_AS_RELEASE: 'yes' });

  expect(started.ownKilobytes).toBeLessThan(100);
  expect(started).toMatchObject({
    packages: ['@modelcontextprotocol/core', '@modelcontextprotocol/server', 'effect', 'zod'],
    filesWithNoCode: [],
    programAndList: [builtReleaseLauncher, matching.stringMatching(/\/tool-listing\.json$/u)],
  });
}, 60_000);
