import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearStateTemporaryDirectory,
  openStateTemporaryDirectory,
} from '../../src/adapters/state-temporary-directory.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const temporaryRoot = (): string => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-state-temporary-'));
  roots.push(root);
  return root;
};

const modeOf = (file: string): number => statSync(file).mode & 0o777;

describe('the temporary directory in the state directory', () => {
  it('is owner-only, and opening it again keeps what it holds', () => {
    const stateDirectory = path.join(temporaryRoot(), 'state');
    const directory = path.join(stateDirectory, 'temporary');
    expect(openStateTemporaryDirectory(stateDirectory)).toBe(directory);
    writeFileSync(path.join(directory, 'in-use'), 'kept');
    chmodSync(directory, 0o755);

    openStateTemporaryDirectory(stateDirectory);

    expect(modeOf(directory)).toBe(0o700);
    expect(readdirSync(directory)).toContain('in-use');
  });

  it('takes over an empty directory, which holds nothing to lose', () => {
    const stateDirectory = temporaryRoot();
    const directory = path.join(stateDirectory, 'temporary');
    mkdirSync(directory);
    openStateTemporaryDirectory(stateDirectory);
    writeFileSync(path.join(directory, 'in-use'), 'kept');

    expect(() => openStateTemporaryDirectory(stateDirectory)).not.toThrow();
  });

  it('is left alone when the state directory is a link', () => {
    const root = temporaryRoot();
    const elsewhere = path.join(root, 'elsewhere');
    const stateDirectory = path.join(root, 'state');
    mkdirSync(path.join(elsewhere, 'temporary'), { recursive: true });
    chmodSync(path.join(elsewhere, 'temporary'), 0o755);
    symlinkSync(elsewhere, stateDirectory);

    expect(() => openStateTemporaryDirectory(stateDirectory)).toThrow('must be a real directory');
    expect(() => clearStateTemporaryDirectory(stateDirectory)).toThrow('must be a real directory');

    expect(readdirSync(path.join(elsewhere, 'temporary'))).toEqual([]);
    expect(modeOf(path.join(elsewhere, 'temporary'))).toBe(0o755);
  });
});
