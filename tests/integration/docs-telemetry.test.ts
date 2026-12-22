import { addAbortListener } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { startChildGroup, stopChildGroup } from '../../control/src/resources/process-signal.ts';
import { requireLane } from '../applicability.ts';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const docsProject = join(repository, 'docs');
const fixture = fileURLToPath(new URL('fixtures/docs-network-guard.mts', import.meta.url));
const docs = ['--filter', '@stendar/docs'];
const commandTimeout = 45_000;
const pageTitle = '<title>Docs telemetry fixture</title>';

function observe(directory: string) {
  mkdirSync(directory);
  const preload = join(directory, 'network-guard.mts');
  const commands = join(directory, 'commands');
  const attempts = join(directory, 'attempts');
  copyFileSync(fixture, preload);
  writeFileSync(commands, '');
  writeFileSync(attempts, '');

  const env: NodeJS.ProcessEnv = {
    CI: 'true',
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    TURBO_TELEMETRY_DISABLED: '1',
    pnpm_config_verify_deps_before_run: 'false',
  };
  for (const name of [
    'PATH',
    'HOME',
    'TMPDIR',
    'COREPACK_HOME',
    'XDG_CACHE_HOME',
    'XDG_DATA_HOME',
  ]) {
    env[name] = process.env[name];
  }
  return {
    env,
    commands: () => readFileSync(commands, 'utf8').trim().split('\n'),
    telemetry: () => ({
      profileInitialized: existsSync(join(directory, 'config', 'astro')),
      attempts: readFileSync(attempts, 'utf8').split('\n').filter(Boolean),
    }),
  };
}

function runPnpm(args: readonly string[], env: NodeJS.ProcessEnv): string {
  const result = spawnSync('corepack', ['pnpm', ...args], {
    cwd: repository,
    env,
    encoding: 'utf8',
    timeout: commandTimeout,
  });
  if (result.error !== undefined) throw result.error;
  expect(result.status, result.stdout + result.stderr).toBe(0);
  return result.stdout;
}

async function serve(
  command: 'dev' | 'preview',
  project: readonly string[],
  env: NodeJS.ProcessEnv,
  onReady?: (running: { readonly origin: string; readonly env: NodeJS.ProcessEnv }) => void,
): Promise<void> {
  const serverEnv = { ...env, ASTRO_DEV_BACKGROUND: '0', ASTRO_PREVIEW_BACKGROUND: '0' };
  const group = startChildGroup((mark) =>
    spawn(
      'corepack',
      ['pnpm', ...docs, command, '--json', '--host', '127.0.0.1', '--port', '0', ...project],
      {
        cwd: repository,
        env: { ...serverEnv, ...mark },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      },
    ),
  );
  const { child } = group;
  let stdout = '';
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });

  let timing: Disposable | undefined;
  try {
    const url = await new Promise<string>((resolve, reject) => {
      const failed = (): void =>
        reject(new Error(`Docs ${command} did not start\n${stdout}\n${stderr}`));
      timing = addAbortListener(AbortSignal.timeout(commandTimeout), failed);
      child.once('error', reject);
      child.once('close', failed);
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
        const local = /\bLocal\s+(http:\/\/127\.0\.0\.1:[1-9]\d*\/)/u.exec(stdout)?.[1];
        if (local !== undefined) resolve(local);
      });
    });
    const response = await fetch(url, { signal: AbortSignal.timeout(commandTimeout) });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(pageTitle);
    onReady?.({ origin: new URL(url).origin, env: serverEnv });
  } finally {
    timing?.[Symbol.dispose]();
    if (child.pid !== undefined) await stopChildGroup(group);
  }
}

interface DocsFixture {
  readonly scratch: string;
  readonly root: string;
  readonly flags: readonly string[];
  readonly site: readonly string[];
}

async function withDocsFixture(use: (fixture: DocsFixture) => Promise<void>): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), 'stendar-docs-telemetry-'));
  try {
    const root = join(scratch, 'docs');
    mkdirSync(join(root, 'src/pages'), { recursive: true });
    writeFileSync(
      join(root, 'astro.config.mjs'),
      "process.chdir(import.meta.dirname); export default { cacheDir: './.astro/cache', vite: { cacheDir: './.astro/vite' } };",
    );
    writeFileSync(
      join(root, 'src/pages/index.astro'),
      `<html><head>${pageTitle}</head><body>{import.meta.url}</body></html>`,
    );
    symlinkSync(join(docsProject, 'node_modules'), join(root, 'node_modules'));
    const flags = ['--root', root];
    await use({ scratch, root, flags, site: [...flags, '--outDir', join(root, 'site')] });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

it('serves and builds the documentation without starting an outbound telemetry request', async (context) => {
  requireLane(context, {
    lane: 'ubuntu-latest',
    condition: process.platform === 'linux',
    reason: 'docs server cleanup uses Linux process-group ownership',
  });
  await withDocsFixture(async ({ scratch, root, flags, site }) => {
    const direct = observe(join(scratch, 'build'));
    runPnpm([...docs, 'build', ...site], direct.env);

    expect(readFileSync(join(root, 'site', 'index.html'), 'utf8')).toContain(
      pathToFileURL(join(root, 'site')).href + '/',
    );

    const dev = observe(join(scratch, 'dev'));
    await serve('dev', flags, dev.env);

    const preview = observe(join(scratch, 'preview'));
    await serve('preview', site, preview.env);

    const turbo = observe(join(scratch, 'turbo'));
    const turboOutput = join(root, 'turbo-site');
    runPnpm(
      [
        'exec',
        'turbo',
        'run',
        'build',
        '--filter=@stendar/docs',
        '--env-mode=strict',
        '--cache=local:w',
        '--cache-dir',
        join(scratch, 'turbo-cache'),
        '--',
        ...flags,
        '--outDir',
        turboOutput,
      ],
      turbo.env,
    );
    const turboPage = readFileSync(join(turboOutput, 'index.html'), 'utf8');
    expect(turboPage).toContain(pageTitle);
    expect(turboPage).toContain(pathToFileURL(turboOutput).href + '/');

    expect(direct.commands()).toContain('build');
    expect(dev.commands()).toContain('dev');
    expect(preview.commands()).toContain('preview');
    expect(turbo.commands()).toContain('build');
    const disabled = { profileInitialized: false, attempts: [] };
    expect({
      build: direct.telemetry(),
      dev: dev.telemetry(),
      preview: preview.telemetry(),
      turbo: turbo.telemetry(),
    }).toEqual({
      build: disabled,
      dev: disabled,
      preview: disabled,
      turbo: disabled,
    });
  });
}, 120_000);

it('reports the running foreground dev and preview servers through status', async (context) => {
  requireLane(context, {
    lane: 'ubuntu-latest',
    condition: process.platform === 'linux',
    reason: 'docs server cleanup uses Linux process-group ownership',
  });
  await withDocsFixture(async ({ scratch, flags, site }) => {
    const { env } = observe(join(scratch, 'status'));
    runPnpm([...docs, 'build', ...site], env);

    const checkStatus = (command: 'dev' | 'preview', args: readonly string[]) =>
      serve(command, args, env, (running) => {
        expect(runPnpm([...docs, command, 'status', ...args], running.env)).toContain(
          running.origin,
        );
      });

    await checkStatus('dev', flags);
    await checkStatus('preview', site);
  });
}, 120_000);
