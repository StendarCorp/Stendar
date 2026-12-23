import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { isolatedChildEnvironment } from './isolated-home.js';

export interface ModuleResolution {
  readonly specifier: string;
  readonly url: string;
  readonly parentUrl: string;
}

export interface ModuleTrace {
  readonly stdout: string;
  readonly resolutions: readonly ModuleResolution[];
}

const marker = 'STENDAR_RESOLVE ';

const resolveHook = [
  "import { registerHooks } from 'node:module';",
  'registerHooks({',
  '  resolve(specifier, context, nextResolve) {',
  '    const result = nextResolve(specifier, context);',
  `    process.stderr.write(\`${marker}\${specifier} \${result.url} \${context.parentURL ?? '-'}\\n\`);`,
  '    return result;',
  '  },',
  '});',
  '',
].join('\n');

export function traceModuleResolution(input: {
  readonly cwd: string;
  readonly script: string;
}): ModuleTrace {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-module-trace-'));
  try {
    const hook = join(directory, 'resolve-hook.mjs');
    writeFileSync(hook, resolveHook);
    const child = spawnSync(
      process.execPath,
      ['--import', pathToFileURL(hook).href, '--input-type=module', '--eval', input.script],
      {
        cwd: input.cwd,
        encoding: 'utf8',
        timeout: 15_000,
        env: { ...isolatedChildEnvironment(), NODE_USE_ENV_PROXY: '0' },
      },
    );
    if (child.status !== 0) {
      throw new Error(`the traced script exited with ${String(child.status)}: ${child.stderr}`);
    }
    const resolutions = child.stderr
      .split('\n')
      .filter((line) => line.startsWith(marker))
      .map((line) => {
        const [specifier = '', url = '', parentUrl = ''] = line.slice(marker.length).split(' ');
        return { specifier, url, parentUrl };
      });
    const imported = new Set(resolutions.map(({ url }) => url));
    if (imported.size < 2) {
      throw new Error(
        `the resolve hook saw ${String(imported.size)} module, so it saw no import past the entry and cannot prove which modules the entry loads. Check that node:module registerHooks still reports nested resolutions in Node ${process.versions.node}.`,
      );
    }
    return { stdout: child.stdout, resolutions };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
