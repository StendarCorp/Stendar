import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { isolatedChildEnvironment } from '../../../tests/isolated-home.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixtureDirectory = resolve(packageRoot, 'tests/fixtures/exchange-plan-compile-fail');
const fixturePath = resolve(fixtureDirectory, 'plan-command.ts');

const sentinel = 'STENDAR_EXCHANGE_PLAN_TYPE_TEST_SENTINEL';
const reportSentinel = `data:text/javascript,${encodeURIComponent(
  `process.stderr.write(${JSON.stringify(`${sentinel}=`)} + String(process.env[${JSON.stringify(sentinel)}]) + '\\n');`,
)}`;

const lineOf = (needle: string): number =>
  readFileSync(fixturePath, 'utf8')
    .split('\n')
    .findIndex((line) => line.includes(needle)) + 1;

describe('exchange plan command type contract', () => {
  it('accepts a parsed plan in the exchange-plan command and refuses one whose base asset is a raw string, so only validated plan input reaches dispatch', () => {
    vi.stubEnv(sentinel, 'inherited');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        reportSentinel,
        resolve(packageRoot, '../../node_modules/typescript/bin/tsc'),
        '-p',
        resolve(fixtureDirectory, 'tsconfig.json'),
        '--pretty',
        'false',
      ],
      { cwd: packageRoot, encoding: 'utf8', env: isolatedChildEnvironment(), timeout: 30_000 },
    );
    const output = `${result.stdout}\n${result.stderr}`;
    const errors = output.split('\n').flatMap((line) => {
      const found = /^(.*)\((\d+),\d+\): error (TS\d+):/u.exec(line);
      return found === null ? [] : [`${found[1] ?? ''}:${found[2] ?? ''} ${found[3] ?? ''}`];
    });

    expect(result.status, output).not.toBe(0);
    expect(errors, output).toEqual([
      `tests/fixtures/exchange-plan-compile-fail/plan-command.ts:${String(lineOf('baseAsset: flag'))} TS2322`,
    ]);
    expect(output).toContain('$brand<"ExchangeAsset">');
    expect(result.stderr, output).toContain(`${sentinel}=undefined`);
  }, 35_000);
});
