import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  closePrivateDirectories,
  openPrivateDirectories,
  privateDirectories,
} from '../src/installation.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const layoutUnder = (profile: 'same-user' | 'system') => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-private-directories-'));
  roots.push(root);
  return {
    profile,
    stateDirectory: path.join(root, 'state'),
    configDirectory: path.join(root, 'config'),
    socketPath: path.join(root, 'run', 'runtime.sock'),
  };
};

const madeWithMode = (directory: string, mode: number): string => {
  mkdirSync(directory);
  chmodSync(directory, mode);
  return directory;
};

const modeOf = (directory: string): number => statSync(directory).mode & 0o777;

describe('closing the directories Stendar keeps private', () => {
  it('reports a config directory that is a link as left open and does not change what the link names', () => {
    const layout = layoutUnder('same-user');
    const elsewhere = madeWithMode(path.join(path.dirname(layout.stateDirectory), 'shared'), 0o755);
    symlinkSync(elsewhere, layout.configDirectory);
    const directories = privateDirectories(layout);

    expect(closePrivateDirectories(directories)).toMatchObject([
      { kind: 'left-open', name: 'config' },
    ]);
    expect(modeOf(elsewhere)).toBe(0o755);
    expect(openPrivateDirectories(directories).map(({ name }) => name)).toEqual(['config']);
  });

  it('keeps the socket directory of the system service open to its client group alone', () => {
    const layout = layoutUnder('system');
    const state = madeWithMode(layout.stateDirectory, 0o750);
    const socketDirectory = madeWithMode(path.dirname(layout.socketPath), 0o775);
    const directories = privateDirectories(layout);

    expect(closePrivateDirectories(directories)).toEqual([
      { kind: 'closed', name: 'state' },
      { kind: 'closed', name: 'socket' },
    ]);
    expect([modeOf(state), modeOf(socketDirectory)]).toEqual([0o700, 0o750]);
    expect(closePrivateDirectories(directories)).toEqual([]);
  });

  it('lists a directory once when state and config share it', () => {
    const layout = layoutUnder('same-user');
    madeWithMode(layout.stateDirectory, 0o755);

    expect(
      openPrivateDirectories(
        privateDirectories({ ...layout, configDirectory: layout.stateDirectory }),
      ).map(({ name }) => name),
    ).toEqual(['state']);
  });
});
