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
import {
  closePrivateDirectories,
  inspectPrivateDirectories,
  installationAccounts,
  type InstallationAccounts,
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

type Layout = ReturnType<typeof layoutUnder>;

const madeWithMode = (directory: string, mode: number): string => {
  mkdirSync(directory);
  chmodSync(directory, mode);
  return directory;
};

const modeOf = (directory: string): number => statSync(directory).mode & 0o777;

const thisUid = process.getuid?.() ?? -1;
const thisGid = process.getegid?.() ?? -1;
const thisAccount: InstallationAccounts = { ownerUid: thisUid, clientGid: thisGid };

const inspectionsOf = (layout: Layout, accounts: InstallationAccounts = thisAccount) =>
  Object.fromEntries(
    inspectPrivateDirectories(layout, accounts).map(({ name, inspection }) => [name, inspection]),
  );

const missing = { kind: 'missing' };

describe('the directories Stendar keeps private', () => {
  it('closes only what inspection reports as open, and leaves the rest as it is', () => {
    const layout = layoutUnder('same-user');
    madeWithMode(layout.stateDirectory, 0o755);
    const elsewhere = madeWithMode(path.join(path.dirname(layout.stateDirectory), 'shared'), 0o755);
    const credentials = madeWithMode(path.join(elsewhere, 'agent-credentials'), 0o755);
    symlinkSync(elsewhere, layout.configDirectory);
    writeFileSync(path.join(layout.stateDirectory, 'audit-exports'), '', { mode: 0o644 });

    expect(inspectionsOf(layout)).toEqual({
      state: { kind: 'open' },
      config: { kind: 'unsupported', reason: 'link' },
      'agent-credentials': { kind: 'unsupported', reason: 'unsupported-enclosing-directory' },
      'audit-exports': { kind: 'unsupported', reason: 'not-a-directory' },
      socket: missing,
    });
    expect(closePrivateDirectories(layout, thisAccount)).toEqual([
      { kind: 'closed', name: 'state' },
      { kind: 'left', name: 'config', reason: 'link' },
      { kind: 'left', name: 'agent-credentials', reason: 'unsupported-enclosing-directory' },
      { kind: 'left', name: 'audit-exports', reason: 'not-a-directory' },
    ]);
    expect([layout.stateDirectory, elsewhere, credentials].map(modeOf)).toEqual([
      0o700, 0o755, 0o755,
    ]);
    expect(inspectionsOf(layout).state).toEqual({ kind: 'closed' });
  });

  it.each([
    [{ ownerUid: thisUid + 1, clientGid: thisGid }, 'unsupported', 'other-owner'],
    [{ ownerUid: undefined, clientGid: undefined }, 'unverified', 'owner-unknown'],
  ] as const)('leaves a state directory as it is for %o', (accounts, kind, reason) => {
    const layout = layoutUnder('same-user');
    madeWithMode(layout.stateDirectory, 0o755);
    madeWithMode(path.join(layout.stateDirectory, 'audit-exports'), 0o755);

    expect(closePrivateDirectories(layout, accounts)).toEqual([
      { kind: 'left', name: 'state', reason },
      { kind: 'left', name: 'audit-exports', reason: 'unsupported-enclosing-directory' },
    ]);
    expect(inspectionsOf(layout, accounts).state).toEqual({ kind, reason });
    expect(modeOf(layout.stateDirectory)).toBe(0o755);
    expect(modeOf(path.join(layout.stateDirectory, 'audit-exports'))).toBe(0o755);
  });

  it.each([
    { group: 'the client group', clientGid: thisGid, found: 'open', left: 0o750 },
    { group: 'another group', clientGid: thisGid + 1, found: 'open', left: 0o700 },
    { group: 'a group it cannot tell', clientGid: undefined, found: 'unverified', left: 0o775 },
  ])(
    'leaves the service socket directory of $group at mode $left',
    ({ clientGid, found, left }) => {
      const layout = layoutUnder('system');
      const socketDirectory = madeWithMode(path.dirname(layout.socketPath), 0o775);
      const accounts = { ownerUid: thisUid, clientGid };

      expect(inspectionsOf(layout, accounts).socket).toMatchObject({ kind: found });
      closePrivateDirectories(layout, accounts);

      expect(modeOf(socketDirectory)).toBe(left);
    },
  );

  it('names a directory once when state and config share it', () => {
    const layout = layoutUnder('same-user');
    madeWithMode(layout.stateDirectory, 0o755);
    madeWithMode(path.join(layout.stateDirectory, 'agent-credentials'), 0o755);

    expect(
      closePrivateDirectories({ ...layout, configDirectory: layout.stateDirectory }, thisAccount),
    ).toEqual([
      { kind: 'closed', name: 'state' },
      { kind: 'closed', name: 'agent-credentials' },
    ]);
  });

  it('names a directory once when two paths lead to it', () => {
    const layout = layoutUnder('same-user');
    madeWithMode(layout.stateDirectory, 0o755);
    const alias = `${path.dirname(layout.stateDirectory)}-alias`;
    symlinkSync(path.dirname(layout.stateDirectory), alias);
    roots.push(alias);

    const inspected = inspectPrivateDirectories(
      { ...layout, configDirectory: path.join(alias, 'state') },
      thisAccount,
    );

    expect(
      inspected.filter(({ inspection }) => inspection.kind === 'open').map(({ name }) => name),
    ).toEqual(['state']);
  });

  it.each(['by the same path', 'by another path'])(
    'leaves a config directory as it is when it is reached %s inside a state directory Stendar cannot close',
    (reached) => {
      const layout = layoutUnder('same-user');
      const root = path.dirname(layout.stateDirectory);
      const target = madeWithMode(path.join(root, 'target'), 0o755);
      const config = madeWithMode(path.join(target, 'config'), 0o755);
      symlinkSync(target, layout.stateDirectory);
      const alias = `${root}-alias`;
      symlinkSync(root, alias);
      roots.push(alias);
      const configDirectory = path.join(
        reached === 'by the same path' ? root : alias,
        'state',
        'config',
      );

      expect(closePrivateDirectories({ ...layout, configDirectory }, thisAccount)).toEqual([
        { kind: 'left', name: 'state', reason: 'link' },
        { kind: 'left', name: 'config', reason: 'unsupported-enclosing-directory' },
      ]);
      expect(modeOf(config)).toBe(0o755);
    },
  );

  it.each(['/', '//', '/.', '/./'])(
    'finds the link itself when the configured path ends in "%s"',
    (ending) => {
      const layout = layoutUnder('same-user');
      const elsewhere = madeWithMode(`${layout.configDirectory}-elsewhere`, 0o755);
      symlinkSync(elsewhere, layout.configDirectory);
      const spelled = { ...layout, configDirectory: `${layout.configDirectory}${ending}` };

      expect(inspectionsOf(spelled).config).toEqual({ kind: 'unsupported', reason: 'link' });
      closePrivateDirectories(spelled, thisAccount);
      expect(modeOf(elsewhere)).toBe(0o755);
    },
  );

  it('leaves an agent credentials directory as it is when the config path leads somewhere else', () => {
    const layout = layoutUnder('same-user');
    const root = path.dirname(layout.stateDirectory);
    const far = madeWithMode(path.join(root, 'far'), 0o755);
    madeWithMode(path.join(far, 'inner'), 0o755);
    const config = madeWithMode(path.join(far, 'config'), 0o755);
    const named = madeWithMode(path.join(root, 'config'), 0o755);
    const credentials = madeWithMode(path.join(named, 'agent-credentials'), 0o755);
    symlinkSync(path.join(far, 'inner'), path.join(root, 'link'));
    const configDirectory = `${root}/link/../config`;

    expect(closePrivateDirectories({ ...layout, configDirectory }, thisAccount)).toEqual([
      { kind: 'closed', name: 'config' },
      { kind: 'left', name: 'agent-credentials', reason: 'outside-its-directory' },
    ]);
    expect([config, named, credentials].map(modeOf)).toEqual([0o700, 0o755, 0o755]);
  });

  it('takes no account for the system service when it is the superuser', () => {
    const superuser = { uid: 0, gid: 990 };

    expect(installationAccounts('system', superuser).ownerUid).toBeUndefined();
    expect(installationAccounts('same-user', superuser).ownerUid).toBe(0);
    expect(installationAccounts('system', { uid: 991, gid: 990 })).toEqual({
      ownerUid: 991,
      clientGid: 990,
    });
  });
});
