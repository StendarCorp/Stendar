import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';

import { failureDetail, reportedFailure } from '../failure-detail.js';
import { processCommandLine } from '../process-ownership.js';
import type { ProductCommandResult } from '../product-command.js';
import { failed, passed, unparsed, verdict } from '../scenario-support.js';
import type {
  InstalledRelease,
  InstalledStop,
  InvariantResult,
  ScenarioContext,
  ScenarioModule,
} from '../types.js';

const launcherNames = ['stendar', 'stendar-mcp-http', 'stendar-mcp-stdio'] as const;
const installPath = '/usr/bin:/bin';
const rejectionExitCode = 2;
const releaseVersionPattern = /^0\.1\.0-beta\.([1-9][0-9]{0,8})$/u;
const releaseStampLine = /^(0\.1\.0-beta\.[1-9][0-9]{0,8}) \(commit ([0-9a-f]{40})\)$/u;
const stampBoundMilliseconds = 60_000;

const artifacts = {
  install: 'release-install-01-install.json',
  reinstall: 'release-install-02-reinstall.json',
  older: 'release-install-03-older-refused.json',
  refusedUninstall: 'release-install-04-uninstall-refused.json',
  uninstall: 'release-install-05-uninstall.json',
  repair: 'release-install-06-repair.json',
} as const;

interface HomeLayout {
  readonly home: string;
  readonly releases: string;
  readonly current: string;
  readonly bin: string;
  readonly config: string;
  readonly state: string;
}

const homeLayout = (home: string): HomeLayout => ({
  home,
  releases: join(home, '.local', 'share', 'stendar', 'releases'),
  current: join(home, '.local', 'share', 'stendar', 'current'),
  bin: join(home, '.local', 'bin'),
  config: join(home, '.config', 'stendar'),
  state: join(home, '.local', 'state', 'stendar'),
});

const freshHome = (context: ScenarioContext, name: string): HomeLayout => {
  const home = join(context.scratchRoot, name);
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true, mode: 0o700 });
  return homeLayout(home);
};

export const releaseStamp = async (
  context: ScenarioContext,
  release: InstalledRelease,
  home: string,
  outputs: InstalledOutputs,
): Promise<string> => {
  const printed = await outputs.capture(() =>
    context.runProduct(
      release.program,
      ['--version'],
      { HOME: home, PATH: installPath, LANG: 'C.UTF-8' },
      stampBoundMilliseconds,
      'replace',
    ),
  );
  const exit =
    printed.status === null
      ? 'stendar --version ended without an exit code'
      : 'stendar --version exited ' + String(printed.status);
  if (printed.timedOut || printed.status !== 0)
    throw reportedFailure(
      printed.timedOut ? exit + '. The version probe timed out' : exit,
      { cause: printed },
      printed.status,
    );
  const stamped = releaseStampLine.exec(printed.stdout.split('\n')[0] ?? '');
  const version = stamped?.[1];
  const commit = stamped?.[2];
  if (version === undefined || commit === undefined) {
    throw reportedFailure(exit + '. No valid release stamp', { cause: printed }, printed.status);
  }
  return version;
};

const nextVersion = (version: string): string => {
  const beta = releaseVersionPattern.exec(version)?.[1];
  if (beta === undefined) throw new Error(`${version} is not a beta release version`);
  return `0.1.0-beta.${String(Number(beta) + 1)}`;
};

export const resultField = (stdout: string, field: string): unknown => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
  } catch {
    return unparsed;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const result: unknown = 'result' in parsed ? parsed.result : parsed;
  return typeof result === 'object' && result !== null ? Reflect.get(result, field) : undefined;
};

const writableByGroupOrOther = (root: string): string[] => {
  const info = lstatSync(root);
  if (info.isSymbolicLink()) return [];
  const own = (info.mode & 0o022) === 0 ? [] : [root];
  if (!info.isDirectory()) return own;
  return [...own, ...readdirSync(root).flatMap((name) => writableByGroupOrOther(join(root, name)))];
};

const entryNames = (directory: string, prefix = ''): string[] =>
  existsSync(directory)
    ? readdirSync(directory)
        .flatMap((name) => {
          const entry = join(prefix, name);
          const info = lstatSync(join(directory, name));
          return info.isDirectory() && !info.isSymbolicLink()
            ? [entry, ...entryNames(join(directory, name), entry)]
            : [entry];
        })
        .sort()
    : [];

const entryIsLink = (entry: string): boolean => {
  try {
    return lstatSync(entry).isSymbolicLink();
  } catch {
    return false;
  }
};

const processesUnder = (home: string): number[] =>
  readdirSync('/proc')
    .filter((entry) => /^[0-9]+$/u.test(entry))
    .map(Number)
    .filter((pid) => processCommandLine(pid)?.some((argument) => argument.includes(home)) === true);

const commandRecord = (result: ProductCommandResult) => ({
  status: result.status,
  stdout: result.stdout,
  stderr: result.stderr,
});

const commandEvidence = (result: ProductCommandResult): string =>
  JSON.stringify(commandRecord(result));

const installFailures = async (
  context: ScenarioContext,
  layout: HomeLayout,
  version: string,
  install: ProductCommandResult,
  outputs: InstalledOutputs,
): Promise<string[]> => {
  const target = join(layout.releases, version);
  if (install.status !== 0) return [`stendar install exited ${String(install.status)}`];
  if (!existsSync(target)) return ['install did not create the release directory'];
  const failures: string[] = [];
  const writable = writableByGroupOrOther(target);
  if (writable.length > 0) {
    failures.push(`${String(writable.length)} release entries allow group or other write`);
  }
  if (realpathSync(layout.current) !== realpathSync(target)) {
    failures.push('current does not point at the installed release');
  }
  for (const name of launcherNames) {
    const link = join(layout.bin, name);
    if (
      !lstatSync(link).isSymbolicLink() ||
      readlinkSync(link) !== join(layout.current, 'bin', name)
    ) {
      failures.push(`${name} does not link to the launcher under current`);
    }
  }
  const printed = await outputs.capture(() =>
    context.runProductWithInput({
      command: join(layout.bin, 'stendar'),
      args: ['--version'],
      environment: { HOME: layout.home, PATH: installPath },
    }),
  );
  if (printed.status !== 0) failures.push('stendar --version exited ' + String(printed.status));
  else if (!printed.stdout.startsWith(version + ' (commit '))
    failures.push('stendar --version did not report the expected version');
  return failures;
};

const runRecorded = (
  context: ScenarioContext,
  outputs: InstalledOutputs,
  input: {
    readonly command: string;
    readonly args: readonly string[];
    readonly home: string;
    readonly input?: string;
    readonly inputDescriptor?: string;
  },
): Promise<ProductCommandResult> =>
  outputs.capture(() =>
    context.runProductWithInput({
      command: input.command,
      args: input.args,
      environment: { HOME: input.home, PATH: installPath },
      ...(input.input === undefined ? {} : { input: input.input }),
      ...(input.inputDescriptor === undefined ? {} : { inputDescriptor: input.inputDescriptor }),
    }),
  );

const olderVersionRefusal = async (
  context: ScenarioContext,
  release: InstalledRelease,
  outputs: InstalledOutputs,
): Promise<InvariantResult> => {
  const id = 'release-install-refuses-older';
  const layout = freshHome(context, 'release-older-home');
  try {
    const version = await releaseStamp(context, release, layout.home, outputs);
    const newerVersion = nextVersion(version);
    const newer = await runRecorded(context, outputs, {
      command: join(release.root, 'bin', 'stendar'),
      args: ['install'],
      home: layout.home,
    });
    renameSync(join(layout.releases, version), join(layout.releases, newerVersion));
    rmSync(layout.current, { force: true });
    symlinkSync(join('releases', newerVersion), layout.current);
    const older = await runRecorded(context, outputs, {
      command: join(release.root, 'bin', 'stendar'),
      args: ['install'],
      home: layout.home,
    });
    context.writeEvidence(
      artifacts.older,
      JSON.stringify({ newer: commandRecord(newer), older: commandRecord(older) }),
    );
    return verdict(id, [
      ...(newer.status === 0 ? [] : [`installing ${version} exited ${String(newer.status)}`]),
      ...(older.status === rejectionExitCode &&
      resultField(older.stdout, 'kind') === 'install-refused' &&
      resultField(older.stdout, 'reason') === 'older-version'
        ? []
        : [`installing ${version} over ${newerVersion} exited ${String(older.status)}`]),
      ...(existsSync(layout.current) &&
      realpathSync(layout.current) === realpathSync(join(layout.releases, newerVersion))
        ? []
        : ['current no longer points at the newer release']),
      ...(existsSync(join(layout.releases, version))
        ? [`the refused ${version} release was copied`]
        : []),
    ]);
  } finally {
    rmSync(layout.home, { recursive: true, force: true });
  }
};

const releaseInstallInvariants = [
  'release-install-creates-release',
  'release-install-path-hint',
  'release-install-starts-nothing',
  'release-reinstall-restores-files',
  'release-install-refuses-older',
  'release-uninstall-refuses-running-daemon',
  'release-uninstall-keeps-state-and-config',
  'release-install-repairs-kept-state',
  'release-install-secrets-unprinted',
] as const;

const notReached = (detail: string): InvariantResult[] =>
  releaseInstallInvariants.map((id) => failed(id, detail));

export class InstalledOutputs {
  private readonly printed: string[] = [];
  private complete = true;
  private confirmed = false;
  private echoed = false;

  observeTerminal(text: string, secrets: readonly string[]) {
    this.echoed ||= secrets.some((secret) => text.includes(secret));
  }

  async capture<
    T extends { readonly stdout: string; readonly stderr?: string; readonly transcript?: string },
  >(action: () => Promise<T>): Promise<T> {
    try {
      const result = await action();
      this.printed.push(result.stdout, result.stderr ?? result.transcript ?? '');
      return result;
    } catch (cause) {
      this.complete = false;
      throw cause;
    }
  }

  stopped({ result, confirmed }: InstalledStop) {
    this.confirmed = confirmed;
    if (result) this.printed.push(result.stdout, result.stderr);
    else this.complete = false;
  }

  inspect(
    id: string,
    state: string,
    secrets: readonly string[],
    setupConfirmed: boolean,
  ): InvariantResult {
    const exposed = (text: string) => secrets.some((secret) => text.includes(secret));
    let leaked = this.echoed || this.printed.some(exposed);
    let unreadable = false;
    for (const name of ['daemon-stderr.log', 'runtime.log']) {
      const path = join(state, name);
      try {
        const file = lstatSync(path, { throwIfNoEntry: false });
        if (!file) continue;
        if (!file.isFile()) unreadable = true;
        else if (exposed(readFileSync(path, 'utf8'))) leaked = true;
      } catch {
        unreadable = true;
      }
    }
    return verdict(id, [
      ...(leaked ? ['an output or log carried a passphrase'] : []),
      ...(unreadable ? ['an installed log could not be inspected'] : []),
      ...(this.complete ? [] : ['installed command output was incomplete']),
      ...(setupConfirmed ? [] : ['installed setup was not confirmed']),
      ...(this.confirmed ? [] : ['installed daemon shutdown was not confirmed']),
    ]);
  }
}

const releaseLifecycle = async (
  context: ScenarioContext,
  release: InstalledRelease,
  layout: HomeLayout,
): Promise<readonly InvariantResult[]> => {
  const outputs = new InstalledOutputs();
  const version = await releaseStamp(context, release, layout.home, outputs);
  const login = `verify login ${randomBytes(18).toString('base64url')}`;
  const unlock = `verify unlock ${randomBytes(18).toString('base64url')}`;
  context.rememberSecret(login);
  context.rememberSecret(unlock);
  const source = join(release.root, 'bin', 'stendar');
  const installation = context.trackInstalledHome(
    layout.home,
    'release-uninstall-keeps-state-and-config',
  );
  const results: InvariantResult[] = [];
  let setupConfirmed = false;
  try {
    const install = await runRecorded(context, outputs, {
      command: source,
      args: ['install'],
      home: layout.home,
    });
    context.writeEvidence(artifacts.install, commandEvidence(install));
    results.push(
      verdict(
        'release-install-creates-release',
        await installFailures(context, layout, version, install, outputs),
      ),
    );
    results.push(
      install.stderr.includes(`Add ${layout.bin} to PATH`)
        ? passed('release-install-path-hint')
        : failed('release-install-path-hint', 'install did not name ~/.local/bin for PATH'),
    );
    const running = processesUnder(layout.home);
    results.push(
      verdict('release-install-starts-nothing', [
        ...(running.length === 0 ? [] : [`${String(running.length)} processes run from the home`]),
        ...(existsSync(layout.config) || existsSync(layout.state)
          ? ['install created a state or config directory']
          : []),
      ]),
    );

    const target = join(layout.releases, version);
    rmSync(join(target, 'bin', 'stendar-mcp-stdio'), { force: true });
    writeFileSync(join(target, 'stray-file'), 'left behind\n');
    const reinstall = await runRecorded(context, outputs, {
      command: source,
      args: ['install'],
      home: layout.home,
    });
    context.writeEvidence(artifacts.reinstall, commandEvidence(reinstall));
    results.push(
      verdict('release-reinstall-restores-files', [
        ...(reinstall.status === 0 && resultField(reinstall.stdout, 'kind') === 'reinstalled'
          ? []
          : [`reinstall exited ${String(reinstall.status)}`]),
        ...(existsSync(join(target, 'bin', 'stendar-mcp-stdio'))
          ? []
          : ['reinstall did not restore the stendar-mcp-stdio launcher']),
        ...(existsSync(join(target, 'stray-file')) ? ['reinstall kept a stray file'] : []),
        ...(readdirSync(layout.releases).length === 1
          ? []
          : ['reinstall left another entry beside the release']),
      ]),
    );

    results.push(await olderVersionRefusal(context, release, outputs));

    const linked = join(layout.bin, 'stendar');
    const setup = await installation.observe('setup', () =>
      runRecorded(context, outputs, {
        command: linked,
        args: [
          'setup',
          '--route',
          'global',
          '--recovery-codes',
          'decline',
          '--unlock-secret-fd',
          '3',
          '--automation',
        ],
        home: layout.home,
        input: `${login}\n`,
        inputDescriptor: `${unlock}\n`,
      }),
    );
    setupConfirmed = setup.status === 0;
    const refused = await runRecorded(context, outputs, {
      command: linked,
      args: ['uninstall'],
      home: layout.home,
    });
    context.writeEvidence(artifacts.refusedUninstall, commandEvidence(refused));
    results.push(
      verdict('release-uninstall-refuses-running-daemon', [
        ...(setupConfirmed ? [] : [`setup in the installed home exited ${String(setup.status)}`]),
        ...(refused.status === rejectionExitCode &&
        resultField(refused.stdout, 'kind') === 'uninstall-refused' &&
        resultField(refused.stdout, 'reason') === 'daemon-running'
          ? []
          : [`uninstall with a running daemon exited ${String(refused.status)}`]),
        ...(existsSync(target) ? [] : ['the refused uninstall removed the release']),
      ]),
    );
    const stopped = await installation.observe('stop', () =>
      runRecorded(context, outputs, {
        command: linked,
        args: ['daemon', 'stop'],
        home: layout.home,
      }),
    );
    const stateBefore = entryNames(layout.state);
    const configBefore = entryNames(layout.config);
    const uninstall = await runRecorded(context, outputs, {
      command: linked,
      args: ['uninstall'],
      home: layout.home,
    });
    context.writeEvidence(artifacts.uninstall, commandEvidence(uninstall));
    results.push(
      verdict('release-uninstall-keeps-state-and-config', [
        ...(stopped.status === 0 ? [] : [`daemon stop exited ${String(stopped.status)}`]),
        ...(uninstall.status === 0 && resultField(uninstall.stdout, 'kind') === 'uninstalled'
          ? []
          : [`uninstall exited ${String(uninstall.status)}`]),
        ...[layout.releases, layout.current, ...launcherNames.map((name) => join(layout.bin, name))]
          .filter((entry) => existsSync(entry) || entryIsLink(entry))
          .map((entry) => `uninstall left ${basename(entry)}`),
        ...(configBefore.includes('custody.json') ? [] : ['setup recorded no custody in config']),
        ...(stateBefore.length > 0 ? [] : ['setup left no state']),
        ...(JSON.stringify(entryNames(layout.state)) === JSON.stringify(stateBefore)
          ? []
          : ['uninstall changed the state directory']),
        ...(JSON.stringify(entryNames(layout.config)) === JSON.stringify(configBefore)
          ? []
          : ['uninstall changed the config directory']),
        ...[layout.state, layout.config]
          .filter((entry) => !uninstall.stderr.includes(entry))
          .map((entry) =>
            entry === layout.state
              ? 'uninstall did not print the retained state directory'
              : 'uninstall did not print the retained config directory',
          ),
        ...(uninstall.stderr.includes('Remove the stendar entry from each client')
          ? []
          : ['uninstall did not tell the user to remove the client entry']),
      ]),
    );
    const repair = await runRecorded(context, outputs, {
      command: source,
      args: ['install'],
      home: layout.home,
    });
    context.writeEvidence(artifacts.repair, commandEvidence(repair));
    results.push(
      verdict('release-install-repairs-kept-state', [
        ...(repair.status === 0 && resultField(repair.stdout, 'kind') === 'repaired'
          ? []
          : [`install over the kept state exited ${String(repair.status)}`]),
        ...(launcherNames.every((name) => existsSync(join(layout.bin, name)))
          ? []
          : ['install over the kept state did not link every launcher']),
        ...(JSON.stringify(entryNames(layout.state)) === JSON.stringify(stateBefore)
          ? []
          : ['install over the kept state changed the state directory']),
        ...(JSON.stringify(entryNames(layout.config)) === JSON.stringify(configBefore)
          ? []
          : ['install over the kept state changed the config directory']),
        ...(repair.stderr.includes('Start the daemon with stendar daemon start.')
          ? []
          : ['install over the kept state did not say to start the daemon']),
      ]),
    );
  } catch (cause) {
    const reason = failureDetail(cause);
    for (const id of releaseInstallInvariants) {
      if (id !== 'release-install-secrets-unprinted' && !results.some((row) => row.id === id))
        results.push(failed(id, reason));
    }
  } finally {
    outputs.stopped(await installation.close());
  }
  results.push(
    outputs.inspect(
      'release-install-secrets-unprinted',
      layout.state,
      [login, unlock],
      setupConfirmed,
    ),
  );
  return results;
};

const mutation = async (context: ScenarioContext): Promise<readonly InvariantResult[]> => {
  const release = context.installedRelease;
  if (release === undefined) return notReached('the run named no installed release');
  const layout = freshHome(context, 'release-home');
  try {
    return await releaseLifecycle(context, release, layout);
  } finally {
    rmSync(layout.home, { recursive: true, force: true });
  }
};

export const releaseInstallScenario: ScenarioModule = {
  name: 'release-install',
  invariantIds: releaseInstallInvariants,
  prerequisites: [],
  applicability: {
    local: true,
    ci: ['ubuntu'],
    build: 'installed',
    platforms: ['linux'],
    terminal: 'none',
  },
  artifacts: Object.values(artifacts),
  ownedProcess: 'runner-daemon',
  daemon: { kind: 'production-entry' },
  phases: { mutation },
};
