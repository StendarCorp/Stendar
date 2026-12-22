import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { closePrivateDirectories, inspectPrivateDirectories } from '../src/installation.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const temporaryRoot = (): string => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-private-directories-'));
  roots.push(root);
  return root;
};

const layoutOf = (stateDirectory: string, configDirectory: string) => ({
  profile: 'same-user' as const,
  stateDirectory,
  configDirectory,
  socketPath: path.join(stateDirectory, 'ipc', 'runtime.sock'),
});

const made = (directory: string): string => {
  mkdirSync(directory, { recursive: true });
  chmodSync(directory, 0o755);
  return directory;
};

const madeInstallation = (root: string) => {
  const state = made(path.join(root, 'state'));
  const config = made(path.join(root, 'config'));
  return {
    state,
    config,
    credentials: made(path.join(config, 'agent-credentials')),
    exports: made(path.join(state, 'audit-exports')),
    socket: made(path.join(state, 'ipc')),
  };
};

const modesOf = (directories: Readonly<Record<string, string>>) =>
  Object.fromEntries(
    Object.entries(directories).map(([name, directory]) => [
      name,
      (statSync(directory).mode & 0o777).toString(8),
    ]),
  );

const thisUid = process.getuid?.();

describe('the directories Stendar keeps private', () => {
  it('closes each one that other accounts can open, once', () => {
    const root = temporaryRoot();
    const directories = madeInstallation(root);
    const layout = layoutOf(directories.state, directories.config);

    expect(closePrivateDirectories(layout)).toEqual(
      ['state', 'audit-exports', 'socket', 'config', 'agent-credentials'].map((name) => ({
        name,
        outcome: 'closed',
      })),
    );
    expect(new Set(Object.values(modesOf(directories)))).toEqual(new Set(['700']));
    expect(closePrivateDirectories(layout)).toEqual([]);
  });

  it('closes a shared state and config directory, and what both hold, once', () => {
    const root = made(path.join(temporaryRoot(), 'shared'));
    made(path.join(root, 'agent-credentials'));
    made(path.join(root, 'audit-exports'));

    expect(closePrivateDirectories(layoutOf(root, root)).map(({ name }) => name)).toEqual([
      'state',
      'agent-credentials',
      'audit-exports',
    ]);
  });

  it('leaves the socket directory of the system service to the service manager', () => {
    const root = temporaryRoot();
    const socket = made(path.join(root, 'run'));
    const layout = {
      ...layoutOf(path.join(root, 'state'), path.join(root, 'config')),
      profile: 'system' as const,
      socketPath: path.join(socket, 'runtime.sock'),
    };

    expect(closePrivateDirectories(layout)).toEqual([]);
    expect(modesOf({ socket })).toEqual({ socket: '755' });
  });

  it('confirms no directory of an account other than the one that runs Stendar', () => {
    const { state, config } = madeInstallation(temporaryRoot());

    for (const ownerUid of [(thisUid ?? 0) + 1, undefined]) {
      expect(inspectPrivateDirectories(layoutOf(state, config), ownerUid)).toEqual([
        { name: 'state', access: 'unconfirmed' },
        { name: 'config', access: 'unconfirmed' },
      ]);
    }
  });

  it.each([
    { spelled: 'plainly', config: (root: string) => `${root}/config`, outcome: 'closed' },
    {
      spelled: 'with a "/" at its end',
      config: (root: string) => `${root}/config/`,
      outcome: 'closed',
    },
    {
      spelled: 'with "//" and "/."',
      config: (root: string) => `${root}//config/.`,
      outcome: 'closed',
    },
    {
      spelled: 'with a ".." that stays',
      config: (root: string) => `${root}/config/../config`,
      outcome: 'closed',
    },
    {
      spelled: 'through a linked parent',
      config: (root: string) => `${root}/alias/config`,
      outcome: 'closed',
    },
    { spelled: 'as a link', config: (root: string) => `${root}/linked`, outcome: 'left' },
    { spelled: 'as a link and "/"', config: (root: string) => `${root}/linked/`, outcome: 'left' },
    {
      spelled: 'as a link and "/."',
      config: (root: string) => `${root}/linked/.`,
      outcome: 'left',
    },
    {
      spelled: 'through a link and ".."',
      config: (root: string) => `${root}/away/../config`,
      outcome: 'left',
    },
    { spelled: 'as a file', config: (root: string) => `${root}/file`, outcome: 'left' },
  ])(
    'finds the config directory configured $spelled and it is $outcome, at start and in doctor alike',
    ({ config, outcome }) => {
      const root = temporaryRoot();
      const { state, ...inConfig } = madeInstallation(root);
      const other = madeInstallation(made(path.join(root, 'other')));
      made(path.join(root, 'other', 'inner'));
      symlinkSync(root, path.join(root, 'alias'));
      symlinkSync(other.config, path.join(root, 'linked'));
      symlinkSync(path.join(root, 'other', 'inner'), path.join(root, 'away'));
      writeFileSync(path.join(root, 'file'), '', { mode: 0o644 });
      const layout = layoutOf(state, config(root));
      const configOf = <Entry extends { readonly name: string }>(entries: readonly Entry[]) =>
        entries.filter(({ name }) => name === 'config' || name === 'agent-credentials');

      const inspection = configOf(inspectPrivateDirectories(layout, thisUid));
      const closing = configOf(closePrivateDirectories(layout));

      expect(closing).toEqual(
        outcome === 'closed'
          ? [
              { name: 'config', outcome },
              { name: 'agent-credentials', outcome },
            ]
          : [{ name: 'config', outcome }],
      );
      expect(inspection).toEqual(
        closing.map(({ name }) => ({
          name,
          access: outcome === 'closed' ? 'open' : 'unconfirmed',
        })),
      );
      expect(new Set(Object.values(modesOf(other)))).toEqual(new Set(['755']));
      expect(modesOf({ config: inConfig.config, credentials: inConfig.credentials })).toEqual(
        outcome === 'closed'
          ? { config: '700', credentials: '700' }
          : { config: '755', credentials: '755' },
      );
    },
  );

  it.each([
    {
      inside: 'state',
      layout: (root: string) => layoutOf(`${root}/linked`, `${root}/linked/config`),
    },
    {
      inside: 'config',
      layout: (root: string) => layoutOf(`${root}/linked/state`, `${root}/linked`),
    },
  ])(
    'judges a directory by itself when it is kept inside the linked $inside directory',
    ({ inside, layout }) => {
      const root = temporaryRoot();
      const target = made(path.join(root, 'target'));
      const { state, config } = madeInstallation(target);
      symlinkSync(target, path.join(root, 'linked'));
      const kept =
        inside === 'state' ? { name: 'config', at: config } : { name: 'state', at: state };

      const inspection = inspectPrivateDirectories(layout(root), thisUid);
      const closing = closePrivateDirectories(layout(root));

      expect(inspection).toContainEqual({ name: inside, access: 'unconfirmed' });
      expect(inspection).toContainEqual({ name: kept.name, access: 'open' });
      expect(closing).toContainEqual({ name: inside, outcome: 'left' });
      expect(closing).toContainEqual({ name: kept.name, outcome: 'closed' });
      expect(modesOf({ target, kept: kept.at })).toEqual({ target: '755', kept: '700' });
    },
  );
});
