import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createWindowsProfileLookup,
  createWslVersionLookup,
  type HostFacts,
  type WindowsProfileLookup,
  type WslVersionLookup,
} from '../src/integration/host-platform.js';
import cliPackage from '../package.json' with { type: 'json' };
import { runIntegrationArgv, type SecretInputStream } from '../src/integration/index.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const environment = (values: NodeJS.ProcessEnv): NodeJS.ProcessEnv => values;

const nativeKernel = '6.8.0-45-generic';
const wslKernel = '5.15.167.4-microsoft-standard-WSL2';

const installation = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-cli-wsl-'));
  roots.push(root);
  const home = path.join(root, 'home');
  mkdirSync(home, { mode: 0o700 });
  return {
    root,
    home,
    stateDirectory: path.join(root, 'state'),
    configDirectory: path.join(root, 'config'),
    env: environment({
      HOME: home,
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: path.join(root, 'config'),
      STENDAR_LOCAL_RUNTIME_STATE_DIR: path.join(root, 'state'),
    }),
  };
};

const linuxMounts = '/dev/sdc / ext4 rw,relatime 0 0\nproc /proc proc rw,nosuid 0 0\n';

const host = (overrides: Partial<HostFacts> = {}): HostFacts => ({
  kernelRelease: () => nativeKernel,
  mountTable: () => linuxMounts,
  linuxUser: () => 'ada',
  nodeVersion: () => 'v22.22.2',
  windowsProfileDirectory: async (): Promise<WindowsProfileLookup> => ({
    kind: 'unavailable',
    reason: 'interop is disabled',
  }),
  wslVersion: async (): Promise<WslVersionLookup> => ({
    kind: 'unavailable',
    reason: 'interop is disabled',
  }),
  bootIdentity: () => ({ kind: 'known', id: '3aefaee4-d987-42b5-9c93-5f2f9627b829' }),
  processStartTime: () => undefined,
  ...overrides,
});

const run = async (
  argv: readonly string[],
  input: {
    readonly env: NodeJS.ProcessEnv;
    readonly host: HostFacts;
    readonly platform?: NodeJS.Platform;
  },
) => {
  let out = '';
  let err = '';
  const sink = (append: (chunk: string) => void) =>
    new Writable({
      write(chunk, _encoding, callback) {
        append(String(chunk));
        callback();
      },
    });
  const code = await runIntegrationArgv(argv, {
    stdin: Readable.from([]) as SecretInputStream,
    stdout: sink((chunk) => {
      out += chunk;
    }),
    stderr: sink((chunk) => {
      err += chunk;
    }),
    env: input.env,
    platform: input.platform ?? 'linux',
    stdinIsTTY: false,
    host: input.host,
    nodeEngineRange: cliPackage.engines.node,
  });
  return { code, out, err };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const resultOf = (stdout: string): Record<string, unknown> => {
  const parsed: unknown = JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
  if (!isRecord(parsed)) throw new Error('result is not an object');
  const envelope = 'result' in parsed ? parsed.result : parsed;
  if (!isRecord(envelope)) throw new Error('result is not a record');
  return envelope;
};

const partsOf = (stdout: string): readonly Record<string, unknown>[] => {
  const parts = resultOf(stdout).parts;
  if (!Array.isArray(parts)) throw new Error('report has no parts');
  return parts.filter(isRecord);
};

const partOf = (stdout: string, kind: string): Record<string, unknown> | undefined =>
  partsOf(stdout).find((part) => part.kind === kind);

describe('stendar doctor platform report', () => {
  it('reports the Node version in use and a never-started daemon on native Linux without a WSL keep-alive part', async () => {
    const installed = installation();

    const { out } = await run(['doctor'], { env: installed.env, host: host() });

    expect(resultOf(out).kind).toBe('doctor');
    expect(partOf(out, 'node')).toMatchObject({
      cause: 'node_supported',
      subjectLabel: 'v22.22.2',
    });
    expect(partOf(out, 'run_state')).toMatchObject({ cause: 'never_started' });
    expect(partOf(out, 'wsl_keep_alive')).toBeUndefined();
  });

  it('reports the platform as a native platform part and no WSL distribution or user part off WSL', async () => {
    const installed = installation();

    const reports = await Promise.all(
      (['linux', 'darwin', 'win32'] as const).map(async (platform) => {
        const { out } = await run(['doctor'], { env: installed.env, host: host(), platform });
        return [partOf(out, 'platform'), partOf(out, 'wsl_distribution'), partOf(out, 'wsl_user')];
      }),
    );

    expect(reports).toEqual(
      (['linux', 'darwin', 'win32'] as const).map((platform) => [
        {
          kind: 'platform',
          subjectLabel: platform,
          state: 'native',
          cause: 'platform_reported',
          needsAction: false,
        },
        undefined,
        undefined,
      ]),
    );
  });

  it('reports the Node version and the run state on darwin and win32 as on Linux', async () => {
    const installed = installation();

    const reports = await Promise.all(
      (['darwin', 'win32'] as const).map(async (platform) => {
        const { out } = await run(['doctor'], { env: installed.env, host: host(), platform });
        return [partOf(out, 'node')?.cause, partOf(out, 'run_state')?.cause];
      }),
    );

    expect(reports).toEqual([
      ['node_supported', 'never_started'],
      ['node_supported', 'never_started'],
    ]);
  });

  it('reports the Node version and an invalid override, and no run state, when the installation paths are invalid', async () => {
    const { out } = await run(['doctor'], {
      env: { HOME: 'relative-home' },
      host: host(),
    });

    expect(partOf(out, 'node')).toMatchObject({ cause: 'node_supported' });
    expect(partOf(out, 'layout')).toMatchObject({ cause: 'layout_override_invalid' });
    expect(partOf(out, 'run_state')).toBeUndefined();
  });
});

const windowsProfile = (wslconfig: string | undefined) => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-cli-profile-'));
  roots.push(root);
  if (wslconfig !== undefined) writeFileSync(path.join(root, '.wslconfig'), wslconfig);
  return root;
};

const wslHost = (profileDirectory: string, version = '3.0.5.0'): HostFacts =>
  host({
    kernelRelease: () => wslKernel,
    windowsProfileDirectory: async () => ({ kind: 'found', directory: profileDirectory }),
    wslVersion: async () => ({ kind: 'found', version }),
  });

const wslEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  ...env,
  WSL_DISTRO_NAME: 'Ubuntu-24.04',
});

const keepAliveLines = [
  '[general]',
  'instanceIdleTimeout=-1',
  'every WSL distribution stays running and keeps its memory until wsl --shutdown or a Windows restart',
  'The setting needs WSL 2.5.4 or later.',
];

const keepAliveStep =
  'Add `instanceIdleTimeout=-1` under `[general]` in `%USERPROFILE%\\.wslconfig`, then run `wsl --shutdown`. The setting needs WSL 2.5.4 or later.';

const updateWslStep =
  'Run `wsl --update` in Windows to get WSL 2.5.4 or later, then run `wsl --shutdown`. Older WSL versions ignore `instanceIdleTimeout`.';

const checkWslVersionStep =
  'Run `wsl --version` in Windows. If WSL is older than 2.5.4, run `wsl --update`, then `wsl --shutdown`, because older versions ignore `instanceIdleTimeout`.';

const keepAliveConfig = '[general]\ninstanceIdleTimeout=-1\n';

describe('stendar doctor under WSL', () => {
  it('reports the platform as WSL and the distribution and the Linux user each in its own informational part', async () => {
    const installed = installation();

    const { out } = await run(['doctor'], {
      env: wslEnv(installed.env),
      host: wslHost(windowsProfile(undefined)),
    });

    expect([
      partOf(out, 'platform'),
      partOf(out, 'wsl_distribution'),
      partOf(out, 'wsl_user'),
    ]).toEqual([
      {
        kind: 'platform',
        subjectLabel: 'linux',
        state: 'wsl',
        cause: 'platform_reported',
        needsAction: false,
      },
      {
        kind: 'wsl_distribution',
        subjectLabel: 'Ubuntu-24.04',
        state: 'reported',
        cause: 'wsl_distribution_reported',
        needsAction: false,
      },
      {
        kind: 'wsl_user',
        subjectLabel: 'ada',
        state: 'reported',
        cause: 'wsl_user_reported',
        needsAction: false,
      },
    ]);
  });

  it('reports the distribution and the Linux user as unknown, without a label, when WSL names neither', async () => {
    const installed = installation();

    const { out } = await run(['doctor'], {
      env: installed.env,
      host: { ...wslHost(windowsProfile(undefined)), linuxUser: () => undefined },
    });

    expect([partOf(out, 'wsl_distribution'), partOf(out, 'wsl_user')]).toEqual([
      {
        kind: 'wsl_distribution',
        state: 'unknown',
        cause: 'wsl_distribution_reported',
        needsAction: false,
      },
      { kind: 'wsl_user', state: 'unknown', cause: 'wsl_user_reported', needsAction: false },
    ]);
  });

  it('reports the keep-alive setting as set without a step when .wslconfig disables the idle timeout', async () => {
    const installed = installation();
    const profile = windowsProfile('[wsl2]\nmemory=8GB\n\n[general]\ninstanceIdleTimeout=-1\n');

    const { out, err } = await run(['doctor'], {
      env: wslEnv(installed.env),
      host: wslHost(profile),
    });

    expect(partOf(out, 'wsl_keep_alive')).toEqual({
      kind: 'wsl_keep_alive',
      state: 'set',
      cause: 'keep_alive_set',
      needsAction: false,
    });
    expect(err).not.toContain('instanceIdleTimeout=-1');
  });

  it('reports the keep-alive setting as set only when the installed WSL is 2.5.4 or later, comparing each version field as a number', async () => {
    const installed = installation();
    const profile = windowsProfile(keepAliveConfig);
    const cases = [
      { version: '2.5.4', expected: 'keep_alive_set' },
      { version: '2.5.4.0', expected: 'keep_alive_set' },
      { version: '2.5.10.0', expected: 'keep_alive_set' },
      { version: '2.10.0.0', expected: 'keep_alive_set' },
      { version: '3.0.5.0', expected: 'keep_alive_set' },
      { version: '2.5.3.0', expected: 'keep_alive_unsupported' },
      { version: '2.4.13.0', expected: 'keep_alive_unsupported' },
      { version: '2.3.26.0', expected: 'keep_alive_unsupported' },
      { version: '1.2.5.0', expected: 'keep_alive_unsupported' },
    ] as const;

    const observed = await Promise.all(
      cases.map(async ({ version }) => {
        const { out } = await run(['doctor'], {
          env: wslEnv(installed.env),
          host: wslHost(profile, version),
        });
        return partOf(out, 'wsl_keep_alive')?.cause;
      }),
    );

    expect(observed).toEqual(cases.map(({ expected }) => expected));
  });

  it('reports the keep-alive setting as unsupported, naming the installed WSL version and the update step, when .wslconfig sets it but WSL is older than 2.5.4', async () => {
    const installed = installation();

    const { out } = await run(['doctor'], {
      env: wslEnv(installed.env),
      host: wslHost(windowsProfile(keepAliveConfig), '2.3.26.0'),
    });

    expect(partOf(out, 'wsl_keep_alive')).toEqual({
      kind: 'wsl_keep_alive',
      subjectLabel: '2.3.26.0',
      state: 'unsupported',
      cause: 'keep_alive_unsupported',
      needsAction: false,
      step: updateWslStep,
    });
  });

  it('reports the keep-alive setting as unverified, with the version check step, when .wslconfig sets it but the WSL version cannot be read', async () => {
    const installed = installation();

    const { out } = await run(['doctor'], {
      env: wslEnv(installed.env),
      host: {
        ...wslHost(windowsProfile(keepAliveConfig)),
        wslVersion: async () => ({ kind: 'unavailable', reason: 'wsl.exe could not start' }),
      },
    });

    expect(partOf(out, 'wsl_keep_alive')).toEqual({
      kind: 'wsl_keep_alive',
      state: 'unverified',
      cause: 'keep_alive_unverified',
      needsAction: false,
      step: checkWslVersionStep,
    });
  });

  it('detects WSL from a kernel release that names Microsoft in either case', async () => {
    const installed = installation();
    const profile = windowsProfile(undefined);

    const causes = await Promise.all(
      ['4.4.0-19041-Microsoft', wslKernel].map(async (kernel) => {
        const { out } = await run(['doctor'], {
          env: wslEnv(installed.env),
          host: { ...wslHost(profile), kernelRelease: () => kernel },
        });
        return partOf(out, 'wsl_keep_alive')?.cause;
      }),
    );

    expect(causes).toEqual(['keep_alive_not_set', 'keep_alive_not_set']);
  });

  it('reports the keep-alive setting as not set, with its step and no action, and prints %USERPROFILE%\\.wslconfig instead of the profile path when .wslconfig is absent', async () => {
    const installed = installation();
    const profile = windowsProfile(undefined);

    const { out, err } = await run(['doctor'], {
      env: wslEnv(installed.env),
      host: wslHost(profile),
    });

    expect(partOf(out, 'wsl_keep_alive')).toEqual({
      kind: 'wsl_keep_alive',
      state: 'not_set',
      cause: 'keep_alive_not_set',
      needsAction: false,
      step: keepAliveStep,
    });
    expect(`${out}${err}`.includes(profile)).toBe(false);
  });

  it('treats only an active instanceIdleTimeout=-1 line in the [general] section as setting the keep-alive', async () => {
    const installed = installation();
    const cases = [
      { text: '[general]\r\n  instanceIdleTimeout = -1  \r\n', expected: 'keep_alive_set' },
      { text: '﻿[general]\ninstanceIdleTimeout=-1\n', expected: 'keep_alive_set' },
      { text: '[wsl2]\ninstanceIdleTimeout=-1\n', expected: 'keep_alive_not_set' },
      { text: 'instanceIdleTimeout=-1\n', expected: 'keep_alive_not_set' },
      { text: '[general]\n# instanceIdleTimeout=-1\n', expected: 'keep_alive_not_set' },
      { text: '[general]\n; instanceIdleTimeout=-1\n', expected: 'keep_alive_not_set' },
      { text: '[general]\ninstanceIdleTimeout=-10\n', expected: 'keep_alive_not_set' },
      { text: '[general]\ninstanceIdleTimeout=15000\n', expected: 'keep_alive_not_set' },
      { text: '[general]\nvmIdleTimeout=-1\n', expected: 'keep_alive_not_set' },
      { text: '[general]\ninstanceIdleTimeout=-1\n[wsl2]\n', expected: 'keep_alive_set' },
    ] as const;

    const observed = await Promise.all(
      cases.map(async ({ text }) => {
        const { out } = await run(['doctor'], {
          env: wslEnv(installed.env),
          host: wslHost(windowsProfile(text)),
        });
        return partOf(out, 'wsl_keep_alive')?.cause;
      }),
    );

    expect(observed).toEqual(cases.map(({ expected }) => expected));
  });

  it('reports the keep-alive setting as unreadable, with the same step and no action, when the Windows profile cannot be found', async () => {
    const installed = installation();

    const { out } = await run(['doctor'], {
      env: wslEnv(installed.env),
      host: host({ kernelRelease: () => wslKernel }),
    });

    expect(partOf(out, 'wsl_keep_alive')).toEqual({
      kind: 'wsl_keep_alive',
      state: 'unreadable',
      cause: 'keep_alive_unreadable',
      needsAction: false,
      step: keepAliveStep,
    });
  });

  it('reports the keep-alive setting as unreadable without the profile path when .wslconfig is not a readable file', async () => {
    const installed = installation();
    const profile = windowsProfile(undefined);
    mkdirSync(path.join(profile, '.wslconfig'));

    const { out, err } = await run(['doctor'], {
      env: wslEnv(installed.env),
      host: wslHost(profile),
    });

    expect(partOf(out, 'wsl_keep_alive')?.cause).toBe('keep_alive_unreadable');
    expect(`${out}${err}`.includes(profile)).toBe(false);
  });

  it('reports the keep-alive setting as unreadable when the mount table cannot be read', async () => {
    const installed = installation();

    const { out } = await run(['doctor'], {
      env: wslEnv(installed.env),
      host: {
        ...wslHost(windowsProfile('[general]\ninstanceIdleTimeout=-1\n')),
        mountTable: () => {
          throw new Error('EACCES');
        },
      },
    });

    expect(partOf(out, 'wsl_keep_alive')?.cause).toBe('keep_alive_unreadable');
  });
});

const escapedMountPoint = (directory: string): string => directory.replaceAll(' ', '\\040');

const plan9Drive = (mountPoint: string): string =>
  `C:\\134 ${escapedMountPoint(mountPoint)} 9p rw,noatime,dirsync,aname=drvfs;path=C:\\134;uid=1000;gid=1000;symlinkroot=/mnt/,mmap,access=client,msize=65536,trans=fd,rfd=5,wfd=5 0 0`;

const mounts = (...lines: readonly string[]): HostFacts['mountTable'] => {
  const table = `${linuxMounts}${lines.map((line) => `${line}\n`).join('')}`;
  return () => table;
};

const setup = (env: NodeJS.ProcessEnv, facts: HostFacts) => run(['setup'], { env, host: facts });

describe('setup on a Windows-mounted directory', () => {
  it('refuses a state directory on the 9p mount of a Windows drive and names the mount before anything is written', async () => {
    const installed = installation();

    const { code, out, err } = await setup(
      installed.env,
      host({ mountTable: mounts(plan9Drive(installed.root)) }),
    );

    expect(code).toBe(2);
    expect(resultOf(out)).toMatchObject({
      kind: 'command-failed',
      code: 'WINDOWS_MOUNTED_DIRECTORY',
    });
    expect(err).toContain(`The state directory ${installed.stateDirectory}`);
    expect(err).toContain(`9p mount ${installed.root}`);
    expect(err).toContain('STENDAR_LOCAL_RUNTIME_STATE_DIR');
    expect(readdirSync(installed.root).sort()).toEqual(['home']);
  });

  it('refuses a config directory on a drvfs mount and names the config directory', async () => {
    const installed = installation();
    const configRoot = path.join(installed.root, 'windows');
    mkdirSync(configRoot);
    const env = {
      ...installed.env,
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: path.join(configRoot, 'config'),
    };

    const { code, err } = await setup(
      env,
      host({ mountTable: mounts(`C:\\134 ${configRoot} drvfs rw,noatime,uid=1000,gid=1000 0 0`) }),
    );

    expect(code).toBe(2);
    expect(err).toContain(`The config directory ${path.join(configRoot, 'config')}`);
    expect(err).toContain(`drvfs mount ${configRoot}`);
    expect(err).toContain('STENDAR_LOCAL_RUNTIME_CONFIG_DIR');
  });

  it('refuses every virtiofs mount and every mount whose source or options name a Windows drive or share', async () => {
    const installed = installation();
    const lines = [
      `drvfsC ${installed.root} virtiofs rw,relatime 0 0`,
      `\\134\\134fileserver\\134share ${installed.root} cifs rw,relatime 0 0`,
      `D:\\134 ${installed.root} fuse rw 0 0`,
      `none ${installed.root} fuse rw,aname=drvfs;path=E:\\134 0 0`,
      `none ${installed.root} fuse rw,path=\\134\\134host\\134share 0 0`,
    ];

    const codes = await Promise.all(
      lines.map(async (line) => {
        const { out } = await setup(installed.env, host({ mountTable: mounts(line) }));
        return resultOf(out).code;
      }),
    );

    expect(codes).toEqual(lines.map(() => 'WINDOWS_MOUNTED_DIRECTORY'));
  });

  it('refuses a state directory that a symbolic link places on a Windows mount', async () => {
    const installed = installation();
    const windowsRoot = path.join(installed.root, 'windows');
    mkdirSync(windowsRoot);
    symlinkSync(windowsRoot, path.join(installed.home, 'linked'));
    const env = {
      ...installed.env,
      STENDAR_LOCAL_RUNTIME_STATE_DIR: path.join(installed.home, 'linked', 'state'),
    };

    const { code, err } = await setup(env, host({ mountTable: mounts(plan9Drive(windowsRoot)) }));

    expect(code).toBe(2);
    expect(err).toContain(`9p mount ${windowsRoot}`);
  });

  it('reads escaped spaces in mount points when it matches a directory to its mount', async () => {
    const installed = installation();
    const spaced = path.join(installed.root, 'Windows Drive');
    mkdirSync(spaced);
    const env = { ...installed.env, STENDAR_LOCAL_RUNTIME_STATE_DIR: path.join(spaced, 'state') };

    const { code, err } = await setup(env, host({ mountTable: mounts(plan9Drive(spaced)) }));

    expect(code).toBe(2);
    expect(err).toContain(`9p mount ${spaced}`);
  });

  it('matches a directory to the deepest mount by whole path components', async () => {
    const installed = installation();
    const lookalike = `${installed.root}-lookalike`;

    const lines = [
      plan9Drive(path.dirname(installed.root)),
      `/dev/sdd ${installed.root} ext4 rw,relatime 0 0`,
      plan9Drive(`${installed.stateDirectory}x`),
      plan9Drive(lookalike),
    ];
    const { err } = await setup(installed.env, host({ mountTable: mounts(...lines) }));

    expect(err).toContain('Non-interactive setup requires --route and --recovery-codes.');
    expect(err).not.toContain('cannot hold owner-only permissions');
  });

  it('uses the mount listed last when two mounts share a mount point', async () => {
    const installed = installation();

    const shadowed = await setup(
      installed.env,
      host({
        mountTable: mounts(plan9Drive(installed.root), `tmpfs ${installed.root} tmpfs rw 0 0`),
      }),
    );
    const shadowing = await setup(
      installed.env,
      host({
        mountTable: mounts(`tmpfs ${installed.root} tmpfs rw 0 0`, plan9Drive(installed.root)),
      }),
    );

    expect(shadowed.err).toContain('Non-interactive setup requires --route and --recovery-codes.');
    expect(resultOf(shadowing.out).code).toBe('WINDOWS_MOUNTED_DIRECTORY');
  });

  it('ignores malformed mount table lines and still refuses the Windows mount among them', async () => {
    const installed = installation();
    const garbage = ['', 'onlyonefield', 'two fields', '\\777bad \\0', `   `];

    const clean = await setup(installed.env, host({ mountTable: mounts(...garbage) }));
    const refused = await setup(
      installed.env,
      host({ mountTable: mounts(...garbage, plan9Drive(installed.root), ...garbage) }),
    );

    expect(clean.err).toContain('Non-interactive setup requires --route and --recovery-codes.');
    expect(resultOf(refused.out).code).toBe('WINDOWS_MOUNTED_DIRECTORY');
  });

  it('continues setup without a mount refusal when the mount table cannot be read', async () => {
    const installed = installation();

    const { err } = await setup(
      installed.env,
      host({
        mountTable: () => {
          throw new Error('EACCES');
        },
      }),
    );

    expect(err).toContain('Non-interactive setup requires --route and --recovery-codes.');
    expect(err).not.toContain('owner-only permissions');
  });

  it('continues setup on a directory in the Linux file system', async () => {
    const installed = installation();

    const { err } = await setup(installed.env, host());

    expect(err).toContain('Non-interactive setup requires --route and --recovery-codes.');
  });
});

describe('setup keep-alive guidance', () => {
  it('prints the .wslconfig setting for the [general] section and its cost under WSL', async () => {
    const installed = installation();

    const { err } = await setup(installed.env, host({ kernelRelease: () => wslKernel }));

    for (const line of keepAliveLines) expect(err).toContain(line);
    expect(err).toContain('%USERPROFILE%\\.wslconfig');
  });

  it('states the idle-stop risk as a possibility WSL does not rule out while a daemon runs, not as a certain stop soon after the last Windows program exits', async () => {
    const installed = installation();

    const { err } = await setup(installed.env, wslHost(windowsProfile(undefined)));

    expect(err).toContain(
      'WSL can stop this distribution after it goes idle with no Windows program using it. If it does, the daemon stops with it. WSL does not promise that a running daemon keeps the distribution from going idle.',
    );
    expect(err).not.toContain('soon after the last Windows program');
  });

  it('names the installed WSL version and tells the user to update first when WSL is older than 2.5.4', async () => {
    const installed = installation();

    const { err } = await setup(installed.env, wslHost(windowsProfile(undefined), '2.3.26.0'));

    expect(err).toContain(
      'This WSL is version 2.3.26.0, which ignores the setting. Run wsl --update in Windows first.',
    );
  });

  it('tells the user how to check the WSL version when it cannot be read', async () => {
    const installed = installation();

    const { err } = await setup(installed.env, host({ kernelRelease: () => wslKernel }));

    expect(err).toContain(
      'Run wsl --version in Windows to check the WSL version, and wsl --update to update it.',
    );
  });

  it('prints no update instruction when WSL is 2.5.4 or later', async () => {
    const installed = installation();

    const { err } = await setup(installed.env, wslHost(windowsProfile(undefined), '2.5.4.0'));

    for (const line of keepAliveLines) expect(err).toContain(line);
    expect(err).not.toContain('wsl --update');
    expect(err).not.toContain('wsl --version');
  });

  it('prints no WSL setting on native Linux', async () => {
    const installed = installation();

    const { err } = await setup(installed.env, host());

    expect(err).not.toContain('instanceIdleTimeout');
  });
});

describe('stendar daemon start on a Windows-mounted directory', () => {
  it('exits 2 with the refusal and names the mount without starting a daemon', async () => {
    const installed = installation();

    const { code, out, err } = await run(['daemon', 'start'], {
      env: installed.env,
      host: host({
        kernelRelease: () => wslKernel,
        mountTable: mounts(plan9Drive(installed.root)),
      }),
    });

    expect(code).toBe(2);
    expect(resultOf(out)).toEqual({
      kind: 'refused',
      reason: 'directory_refused',
      refusal: {
        kind: 'windows-mounted-directory',
        directory: 'state',
        path: installed.stateDirectory,
        mountPoint: installed.root,
        fileSystem: '9p',
      },
    });
    expect(err).toContain(`9p mount ${installed.root}, which cannot hold owner-only permissions`);
    expect(readdirSync(installed.root)).toEqual(['home']);
  });
});

const powershellPath = ['Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'];

const fakeTool = (file: string, record: string, behavior: string): void => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    [
      `#!${process.execPath}`,
      "const fs = require('node:fs');",
      `fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), env: process.env, stdin: fs.readFileSync(0, 'utf8') }));`,
      behavior,
      '',
    ].join('\n'),
    { mode: 0o700 },
  );
};

const windowsTools = (input: {
  readonly powershell: string | undefined;
  readonly wslpath?: string;
}) => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-cli-interop-'));
  roots.push(root);
  const drive = path.join(root, 'c');
  mkdirSync(drive);
  const powershellRecord = path.join(root, 'powershell.json');
  const wslpathRecord = path.join(root, 'wslpath.json');
  if (input.powershell !== undefined) {
    fakeTool(path.join(drive, ...powershellPath), powershellRecord, input.powershell);
  }
  const wslpath = path.join(root, 'wslpath');
  fakeTool(
    wslpath,
    wslpathRecord,
    input.wslpath ?? "process.stdout.write('/mnt/c/Users/Tom & Jerry Jos\u00e9\\n');",
  );
  const read = (file: string) => {
    const recorded: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (
      !isRecord(recorded) ||
      !Array.isArray(recorded.argv) ||
      !recorded.argv.every((entry) => typeof entry === 'string') ||
      !isRecord(recorded.env) ||
      typeof recorded.stdin !== 'string'
    ) {
      throw new Error(`${file} is not a tool record`);
    }
    return { argv: recorded.argv, env: recorded.env, stdin: recorded.stdin };
  };
  return {
    wslpath,
    mountTable: `${linuxMounts}${plan9Drive(drive)}\n`,
    powershellRecord: () => read(powershellRecord),
    wslpathRecord: () => read(wslpathRecord),
    wslpathRan: () => readdirSync(root).includes('wslpath.json'),
  };
};

const windowsProfilePath = 'C:\\Users\\Tom & Jerry Jos\u00e9';

describe('Windows profile lookup through WSL interop', () => {
  it('runs PowerShell from the C: drive with a fixed UTF-8 script, closed stdin and only WSL_INTEROP, then converts its answer with wslpath -u', async () => {
    const tools = windowsTools({
      powershell: `process.stdout.write('\\uFEFF' + ${JSON.stringify(windowsProfilePath)} + '\\r\\n');`,
    });
    const lookup = createWindowsProfileLookup({
      wslpath: tools.wslpath,
      timeoutMilliseconds: 10_000,
    });

    const found = await lookup({
      env: {
        WSL_INTEROP: '/run/WSL/12_interop',
        PATH: '/usr/bin',
        STENDAR_LOCAL_RUNTIME_STATE_DIR: '/home/ada/state',
        WSLENV: 'STENDAR_LOCAL_RUNTIME_STATE_DIR',
      },
      mountTable: tools.mountTable,
    });

    expect(found).toEqual({ kind: 'found', directory: '/mnt/c/Users/Tom & Jerry Jos\u00e9' });
    const powershell = tools.powershellRecord();
    expect(powershell.argv.slice(0, 4)).toEqual([
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-Command',
    ]);
    expect(powershell.argv).toHaveLength(5);
    expect(powershell.argv[4]).toContain("[Environment]::GetFolderPath('UserProfile')");
    expect(powershell.argv[4]).toContain('UTF8Encoding');
    expect(powershell.env).toEqual({ WSL_INTEROP: '/run/WSL/12_interop' });
    expect(powershell.stdin).toBe('');
    const wslpath = tools.wslpathRecord();
    expect(wslpath.argv).toEqual(['-u', windowsProfilePath]);
    expect(wslpath.env).toEqual({});
  });

  it('passes PowerShell an empty environment when the session has no WSL_INTEROP', async () => {
    const tools = windowsTools({
      powershell: `process.stdout.write(${JSON.stringify(windowsProfilePath)});`,
    });

    await createWindowsProfileLookup({ wslpath: tools.wslpath, timeoutMilliseconds: 10_000 })({
      env: { PATH: '/usr/bin' },
      mountTable: tools.mountTable,
    });

    expect(tools.powershellRecord().env).toEqual({});
  });

  it('reports the profile unavailable and never runs wslpath when PowerShell does not print exactly one Windows path', async () => {
    const outputs = [
      '',
      'not a path',
      'C:\\Users\\ada\r\nD:\\Users\\ada',
      '%USERPROFILE%',
      '\\\\server\\share',
    ];

    const results = await Promise.all(
      outputs.map(async (output) => {
        const tools = windowsTools({
          powershell: `process.stdout.write(${JSON.stringify(output)});`,
        });
        const result = await createWindowsProfileLookup({
          wslpath: tools.wslpath,
          timeoutMilliseconds: 10_000,
        })({ env: {}, mountTable: tools.mountTable });
        return { result, wslpathRan: tools.wslpathRan() };
      }),
    );

    expect(results).toEqual(
      outputs.map(() => ({
        result: { kind: 'unavailable', reason: 'PowerShell did not print one Windows path' },
        wslpathRan: false,
      })),
    );
  });

  it('stops PowerShell and reports a timeout when it runs past the deadline', async () => {
    const tools = windowsTools({ powershell: 'setTimeout(() => undefined, 30_000);' });
    const started = Date.now();

    const result = await createWindowsProfileLookup({
      wslpath: tools.wslpath,
      timeoutMilliseconds: 300,
    })({ env: {}, mountTable: tools.mountTable });

    expect(result).toEqual({ kind: 'unavailable', reason: 'PowerShell timed out' });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('reports the profile unavailable when PowerShell writes more output than the cap', async () => {
    const tools = windowsTools({
      powershell: "process.stdout.write('C:\\\\' + 'a'.repeat(65_536));",
    });

    const result = await createWindowsProfileLookup({
      wslpath: tools.wslpath,
      timeoutMilliseconds: 10_000,
    })({ env: {}, mountTable: tools.mountTable });

    expect(result).toEqual({ kind: 'unavailable', reason: 'PowerShell wrote too much output' });
    expect(tools.wslpathRan()).toBe(false);
  });

  it('reports the profile unavailable when PowerShell exits with an error', async () => {
    const tools = windowsTools({
      powershell: `process.stdout.write(${JSON.stringify(windowsProfilePath)}); process.exitCode = 1;`,
    });

    const result = await createWindowsProfileLookup({
      wslpath: tools.wslpath,
      timeoutMilliseconds: 10_000,
    })({ env: {}, mountTable: tools.mountTable });

    expect(result).toEqual({ kind: 'unavailable', reason: 'PowerShell exited with code 1' });
  });

  it('reports the profile unavailable when PowerShell is missing from the C: drive', async () => {
    const tools = windowsTools({ powershell: undefined });

    const result = await createWindowsProfileLookup({
      wslpath: tools.wslpath,
      timeoutMilliseconds: 10_000,
    })({ env: {}, mountTable: tools.mountTable });

    expect(result).toEqual({ kind: 'unavailable', reason: 'PowerShell could not start' });
  });

  it('reports the profile unavailable without running anything when no C: drive is mounted', async () => {
    const tools = windowsTools({
      powershell: `process.stdout.write(${JSON.stringify(windowsProfilePath)});`,
    });

    const result = await createWindowsProfileLookup({
      wslpath: tools.wslpath,
      timeoutMilliseconds: 10_000,
    })({ env: {}, mountTable: linuxMounts });

    expect(result).toEqual({ kind: 'unavailable', reason: 'the C: drive is not mounted' });
    expect(readdirSync(path.dirname(tools.wslpath))).not.toContain('powershell.json');
  });

  it('reports the profile unavailable when wslpath fails or prints no absolute Linux path', async () => {
    const behaviors = [
      'process.exitCode = 1;',
      "process.stdout.write('relative/path\\n');",
      "process.stdout.write('/mnt/c/a\\n/mnt/c/b\\n');",
    ];

    const kinds = await Promise.all(
      behaviors.map(async (behavior) => {
        const tools = windowsTools({
          powershell: `process.stdout.write(${JSON.stringify(windowsProfilePath)});`,
          wslpath: behavior,
        });
        const result = await createWindowsProfileLookup({
          wslpath: tools.wslpath,
          timeoutMilliseconds: 10_000,
        })({ env: {}, mountTable: tools.mountTable });
        return result;
      }),
    );

    expect(kinds).toEqual([
      { kind: 'unavailable', reason: 'wslpath exited with code 1' },
      { kind: 'unavailable', reason: 'wslpath did not print one absolute Linux path' },
      { kind: 'unavailable', reason: 'wslpath did not print one absolute Linux path' },
    ]);
  });
});

const wslTool = (behavior: string | undefined) => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-cli-wsl-version-'));
  roots.push(root);
  const drive = path.join(root, 'c');
  mkdirSync(drive);
  const record = path.join(root, 'wsl.json');
  if (behavior !== undefined) {
    fakeTool(path.join(drive, 'Windows', 'System32', 'wsl.exe'), record, behavior);
  }
  return {
    mountTable: `${linuxMounts}${plan9Drive(drive)}\n`,
    record: (): unknown => JSON.parse(readFileSync(record, 'utf8')),
    ran: () => readdirSync(root).includes('wsl.json'),
  };
};

const utf16Output = (text: string): string =>
  `process.stdout.write(Buffer.from(${JSON.stringify(`\uFEFF${text}`)}, 'utf16le'));`;

const versionReport = [
  'WSL version: 2.3.26.0',
  'Kernel version: 5.15.167.4-1',
  'WSLg version: 1.0.65',
  'MSRDC version: 1.2.5620',
  'Direct3D version: 1.611.1-81528511',
  'DXCore version: 10.0.26100.1-240331-1435.ge-release',
  'Windows version: 10.0.26200.9974',
  '',
].join('\r\n');

describe('WSL version lookup through WSL interop', () => {
  it('runs wsl.exe --version from the C: drive with closed stdin and only WSL_INTEROP, and reads the version from its first line', async () => {
    const tool = wslTool(`process.stdout.write(${JSON.stringify(versionReport)});`);

    const result = await createWslVersionLookup({ timeoutMilliseconds: 10_000 })({
      env: { WSL_INTEROP: '/run/WSL/12_interop', PATH: '/usr/bin', HOME: '/home/ada' },
      mountTable: tool.mountTable,
    });

    expect(result).toEqual({ kind: 'found', version: '2.3.26.0' });
    expect(tool.record()).toEqual({
      argv: ['--version'],
      env: { WSL_INTEROP: '/run/WSL/12_interop' },
      stdin: '',
    });
  });

  it('reads the version from the UTF-16 output with a byte order mark that wsl.exe writes by default', async () => {
    const result = await createWslVersionLookup({ timeoutMilliseconds: 10_000 })({
      env: {},
      mountTable: wslTool(utf16Output(versionReport)).mountTable,
    });

    expect(result).toEqual({ kind: 'found', version: '2.3.26.0' });
  });

  it('reads the version from a translated first line in UTF-16 or UTF-8 output', async () => {
    const outputs = [
      utf16Output('WSL-Version: 3.0.5.0\r\nKernelversion: 6.18.58.1\r\n'),
      `process.stdout.write(${JSON.stringify('WSL \u30d0\u30fc\u30b8\u30e7\u30f3: 2.5.4.0\nKernel version: 6.6.87.1\n')});`,
    ];

    const results = await Promise.all(
      outputs.map(async (behavior) =>
        createWslVersionLookup({ timeoutMilliseconds: 10_000 })({
          env: {},
          mountTable: wslTool(behavior).mountTable,
        }),
      ),
    );

    expect(results).toEqual([
      { kind: 'found', version: '3.0.5.0' },
      { kind: 'found', version: '2.5.4.0' },
    ]);
  });

  it('reports the version unavailable when the first line does not hold exactly one version', async () => {
    const outputs = [
      '',
      'Invalid command line option: --version\r\n',
      'WSL version: 2.3\r\n',
      'WSL version: 2.3.26.0 2.5.4.0\r\n',
      '\r\nWSL version: 2.3.26.0\r\n',
    ];

    const results = await Promise.all(
      outputs.map(async (output) =>
        createWslVersionLookup({ timeoutMilliseconds: 10_000 })({
          env: {},
          mountTable: wslTool(`process.stdout.write(${JSON.stringify(output)});`).mountTable,
        }),
      ),
    );

    expect(results).toEqual(
      outputs.map(() => ({ kind: 'unavailable', reason: 'wsl.exe did not print a WSL version' })),
    );
  });

  it('reports the version unavailable when wsl.exe exits with an error, as an inbox wsl.exe does for --version', async () => {
    const tool = wslTool(
      `process.stdout.write(${JSON.stringify(versionReport)}); process.exitCode = 1;`,
    );

    const result = await createWslVersionLookup({ timeoutMilliseconds: 10_000 })({
      env: {},
      mountTable: tool.mountTable,
    });

    expect(result).toEqual({ kind: 'unavailable', reason: 'wsl.exe exited with code 1' });
  });

  it('reports the version unavailable when wsl.exe is missing from the C: drive', async () => {
    const result = await createWslVersionLookup({ timeoutMilliseconds: 10_000 })({
      env: {},
      mountTable: wslTool(undefined).mountTable,
    });

    expect(result).toEqual({ kind: 'unavailable', reason: 'wsl.exe could not start' });
  });

  it('stops wsl.exe and reports a timeout when it runs past the deadline', async () => {
    const started = Date.now();

    const result = await createWslVersionLookup({ timeoutMilliseconds: 300 })({
      env: {},
      mountTable: wslTool('setTimeout(() => undefined, 30_000);').mountTable,
    });

    expect(result).toEqual({ kind: 'unavailable', reason: 'wsl.exe timed out' });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('reports the version unavailable when wsl.exe writes more output than the cap', async () => {
    const result = await createWslVersionLookup({ timeoutMilliseconds: 10_000 })({
      env: {},
      mountTable: wslTool("process.stdout.write('WSL version: 2.5.4.0' + 'a'.repeat(65_536));")
        .mountTable,
    });

    expect(result).toEqual({ kind: 'unavailable', reason: 'wsl.exe wrote too much output' });
  });

  it('reports the version unavailable without running anything when no C: drive is mounted', async () => {
    const tool = wslTool(`process.stdout.write(${JSON.stringify(versionReport)});`);

    const result = await createWslVersionLookup({ timeoutMilliseconds: 10_000 })({
      env: {},
      mountTable: linuxMounts,
    });

    expect(result).toEqual({ kind: 'unavailable', reason: 'the C: drive is not mounted' });
    expect(tool.ran()).toBe(false);
  });
});
