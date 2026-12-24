import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { githubJson, readArtifact } from './review-artifacts.ts';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'review-artifacts-test-'));
  vi.stubEnv('PATH', `${root}:${process.env.PATH}`);
  vi.stubEnv('TMPDIR', root);
  vi.stubEnv('GH_TOKEN', 'placeholder');
  writeFileSync(
    join(root, 'gh'),
    `#!/bin/sh
cd "$(dirname "$0")" || exit 1
case "$*" in
  'api --method GET repos/org/app/actions/runs/5') echo '{"id":5}' ;;
  'api --method GET repos/org/app/actions/runs/5/artifacts?name=stendar-review-plan') cat listing ;;
  'api --method GET repos/org/app/actions/artifacts/7/zip') cat archive ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o700 },
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it('reads workflow metadata with a GET', () => {
  expect(githubJson('repos/org/app/actions/runs/5')).toEqual({ id: 5 });
});

const name = 'stendar-review-plan';
const filename = 'stendar-review-plan.json';
const read = () => readArtifact('org/app', 5, name, filename);

function upload(files: Record<string, string> = { [filename]: '{"version":2}\n' }) {
  for (const [path, content] of Object.entries(files)) writeFileSync(join(root, path), content);
  const archive = execFileSync('zip', ['-q', '-', ...Object.keys(files)], { cwd: root });
  writeFileSync(join(root, 'archive'), archive);
  const digest = 'sha256:' + createHash('sha256').update(archive).digest('hex');
  return { id: 7, name, expired: false, workflow_run: { id: 5 }, digest };
}

function list(artifacts: unknown[], total_count = artifacts.length) {
  writeFileSync(join(root, 'listing'), JSON.stringify({ total_count, artifacts }));
}

it('returns the exact uploaded bytes from the requested run', () => {
  list([upload()]);
  const before = readdirSync(root);
  expect(read()).toEqual(Buffer.from('{"version":2}\n'));
  expect(readdirSync(root)).toEqual(before);
});

it.each([
  { name: 'unrelated' },
  { expired: true },
  { workflow_run: { id: 6 } },
  { workflow_run: null },
  { id: '7' },
])('rejects invalid artifact metadata %o', (change) => {
  list([{ ...upload(), ...change }]);
  expect(read).toThrow();
});

it.each([
  [0, 0],
  [2, 2],
  [1, 2],
])('rejects %i artifacts of %i reported', (count, total) => {
  const artifact = upload();
  list(
    Array.from({ length: count }, () => artifact),
    total,
  );
  expect(read).toThrow();
});

it.each([null, 'sha256:' + '0'.repeat(64)])(
  'rejects an archive without a matching digest (%s)',
  (digest) => {
    list([{ ...upload(), digest }]);
    expect(read).toThrow();
  },
);

it.each([{ 'other.json': '{}' }, { [filename]: '{}', 'other.json': '{}' }])(
  'rejects an unexpected archive layout and cleans up %o',
  (files) => {
    list([upload(files)]);
    const before = readdirSync(root);
    expect(read).toThrow();
    expect(readdirSync(root)).toEqual(before);
  },
);

it('bounds decompressed output and cleans up after a failed read', () => {
  list([upload({ [filename]: ' '.repeat(16 * 1024 * 1024 + 1) })]);
  const before = readdirSync(root);
  expect(read).toThrow();
  expect(readdirSync(root)).toEqual(before);
});

it('ends an unzip that ignores a request to stop once its output passes the limit', () => {
  list([upload()]);
  writeFileSync(
    join(root, 'unzip'),
    `#!/bin/sh
trap '' TERM
case "$1" in
  -Z1) echo ${filename} ;;
  *) head -c ${16 * 1024 * 1024 + 1} /dev/zero; sleep 3; : > "$(dirname "$0")/outlived" ;;
esac
`,
    { mode: 0o700 },
  );
  expect(read).toThrow();
  expect(existsSync(join(root, 'outlived'))).toBe(false);
});
