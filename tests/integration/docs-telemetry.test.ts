import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { childRunning, stopChild } from '../../control/src/resources/process-signal.ts';
import { requireLane } from '../applicability.ts';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const fixture = fileURLToPath(new URL('fixtures/docs-network-guard.mjs', import.meta.url));
const docs = ['--filter', '@stendar/docs'];
const commandTimeout = 45_000;

function observe(directory: string) {
  mkdirSync(directory);
  const preload = join(directory, 'network-guard.mjs');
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
    attempts: () => readFileSync(attempts, 'utf8').split('\n').filter(Boolean),
  };
}

function build(args: readonly string[], env: NodeJS.ProcessEnv): void {
  const result = spawnSync('corepack', ['pnpm', ...args], {
    cwd: repository,
    env,
    encoding: 'utf8',
    timeout: commandTimeout,
  });
  if (result.error !== undefined) throw result.error;
  expect(result.status, result.stdout + result.stderr).toBe(0);
}

async function serve(
  command: 'dev' | 'preview',
  output: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const child = spawn(
    'corepack',
    [
      'pnpm',
      ...docs,
      command,
      '--ignore-lock',
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--outDir',
      output,
    ],
    {
      cwd: repository,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  let spawnError: Error | undefined;
  child.on('error', (error) => (spawnError = error));

  try {
    const deadline = Date.now() + commandTimeout;
    while (Date.now() < deadline && childRunning(child) && spawnError === undefined) {
      const url = /http:\/\/127\.0\.0\.1:[1-9]\d*\//u.exec(stdout)?.[0];
      if (url !== undefined) {
        const response = await fetch(url, { signal: AbortSignal.timeout(commandTimeout) });
        expect(response.status).toBe(200);
        expect(await response.text()).toContain('<title>Stendar | Stendar</title>');
        return;
      }
      await delay(25);
    }
    if (spawnError !== undefined) throw spawnError;
    throw new Error(`Docs ${command} did not start\n${stdout}\n${stderr}`);
  } finally {
    if (child.pid !== undefined) await stopChild(child, { group: true });
  }
}

it('serves and builds the documentation without starting an outbound telemetry request', async (context) => {
  requireLane(context, {
    lane: 'ubuntu-latest',
    condition: process.platform === 'linux',
    reason: 'docs server cleanup uses Linux process-group ownership',
  });
  const turboDirectory = join(repository, '.turbo');
  mkdirSync(turboDirectory, { recursive: true });
  const scratch = mkdtempSync(join(turboDirectory, 'docs-telemetry-'));
  try {
    const output = join(scratch, 'site');
    const direct = observe(join(scratch, 'build'));
    build([...docs, 'build', '--outDir', output], direct.env);

    const dev = observe(join(scratch, 'dev'));
    await serve('dev', join(scratch, 'dev-output'), dev.env);

    const preview = observe(join(scratch, 'preview'));
    await serve('preview', output, preview.env);

    const turbo = observe(join(scratch, 'turbo'));
    const turboOutput = join(scratch, 'turbo-site');
    build(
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
        '--outDir',
        turboOutput,
      ],
      turbo.env,
    );
    expect(readFileSync(join(turboOutput, 'index.html'), 'utf8')).toContain(
      '<title>Stendar | Stendar</title>',
    );

    expect(direct.commands()).toContain('build');
    expect(dev.commands()).toContain('dev');
    expect(preview.commands()).toContain('preview');
    expect(turbo.commands()).toContain('build');
    expect({
      build: direct.attempts(),
      dev: dev.attempts(),
      preview: preview.attempts(),
      turbo: turbo.attempts(),
    }).toEqual({
      build: [],
      dev: [],
      preview: [],
      turbo: [],
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, 120_000);
