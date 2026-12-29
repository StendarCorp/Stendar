import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { processRunning } from '@stendar/control/resources/process-signal';
import { coinbaseHostFor } from '@stendar/provider-coinbase';
import { readCoinbaseFixtureRecord } from '@stendar/verification-venue/coinbase';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { requireLane } from '../../../tests/applicability.js';
import { isolatedChildEnvironment } from '../../../tests/isolated-home.js';
import { testClockPreload } from '../../../tests/test-clock-option.js';
import { matching } from '../../../tests/matchers.js';

import { generateCoinbaseFixtureKey } from '../src/coinbase-fixture-support.js';
import { clockAgreementMilliseconds } from '../src/fake-coinbase/configuration.js';
import { namespaceDaemonLaunch } from '../src/fake-coinbase/namespace-daemon.js';
import {
  commandOnPath,
  elevatedLaunch,
  elevationAvailable,
  elevationOptIn,
  elevationOptInVariable,
  hostRedirectCapability,
  killCommand,
  type HostRedirectCapability,
  namespaceCommands,
  nodeProgramCommand,
  privilegedPath,
} from '../src/fake-coinbase/privilege.js';
import { fakeCoinbaseLiveHosts } from '../src/fake-coinbase/routing.js';
import {
  openFakeCoinbaseWorld,
  stopFront,
  type FakeCoinbaseWorld,
} from '../src/fake-coinbase/world.js';

const frontProgram = fileURLToPath(
  new URL('../dist/fake-coinbase/front-program.js', import.meta.url),
);
const namespaceDaemonProgram = fileURLToPath(
  new URL('../dist/fake-coinbase/namespace-daemon-program.js', import.meta.url),
);
const key = generateCoinbaseFixtureKey();
const directories: string[] = [];
const worlds: FakeCoinbaseWorld[] = [];

afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const runWithoutRootElevation = (): HostRedirectCapability =>
  hostRedirectCapability({
    uid: 1000,
    commands: [],
    locate: commandOnPath,
    canElevate: elevationAvailable,
    context: process.env.GITHUB_ACTIONS === undefined ? 'local' : 'ci',
    optIn: elevationOptIn(),
  });

const worldDirectory = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-fake-coinbase-world-'));
  directories.push(directory);
  return directory;
};

const elevatedReading = (input: {
  readonly elevate: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}) => {
  const program = join(worldDirectory(), 'read-clock.cjs');
  writeFileSync(
    program,
    "console.log(Date.now()); console.log(JSON.stringify(process.env.NODE_OPTIONS ?? ''));",
  );
  chmodSync(program, 0o644);
  const [command, ...args] = nodeProgramCommand({
    nodeExecutable: process.execPath,
    program,
    args: [],
  });
  const launch = elevatedLaunch({ elevate: input.elevate, command, args });
  const before = Date.now();
  const run = spawnSync(launch.command, [...launch.args], { encoding: 'utf8', env: input.env });
  const after = Date.now();
  const [reading = '', options = 'null'] = run.stdout.trim().split('\n');
  return {
    before,
    after,
    stderr: run.stderr,
    reading: Number(reading),
    options: String(JSON.parse(options)),
  };
};

const worldInput = (directory: string, programPath: string) => ({
  directory,
  exchangeConfiguration: {
    keys: [{ keyName: key.keyName, publicKeyPem: key.publicKeyPem }],
    portfolio: { uuid: '1f2e3d4c-5b6a-4987-8765-432112345678', type: 'DEFAULT' },
    permissions: { canView: true, canTrade: true, canTransfer: false },
    balances: [[{ currency: 'USD', available: '10', hold: '0' }]],
  },
  elevate: [],
  uid: process.getuid?.() ?? 0,
  gid: process.getgid?.() ?? 0,
  port: 0,
  logPath: join(directory, 'front.log'),
  programPath,
});

const openWorld = async (
  overrides: {
    readonly elevate?: readonly string[];
    readonly directory?: string;
    readonly programPath?: string;
    readonly loopbackAddress?: string;
    readonly signal?: AbortSignal;
    readonly stopDeadlineMilliseconds?: number;
  } = {},
): Promise<FakeCoinbaseWorld> => {
  const directory = overrides.directory ?? worldDirectory();
  const world = await openFakeCoinbaseWorld({
    ...worldInput(directory, overrides.programPath ?? frontProgram),
    elevate: overrides.elevate ?? [],
    ...(overrides.loopbackAddress === undefined
      ? {}
      : { loopbackAddress: overrides.loopbackAddress }),
    signal: overrides.signal ?? AbortSignal.timeout(30_000),
    ...(overrides.stopDeadlineMilliseconds === undefined
      ? {}
      : { stopDeadlineMilliseconds: overrides.stopDeadlineMilliseconds }),
  });
  worlds.push(world);
  return world;
};

describe('Fake Coinbase world', () => {
  it('serves a handshake for every live Coinbase host and writes the exchange state outside the product directories', async () => {
    const world = await openWorld();

    expect(world.port).toBeGreaterThan(0);
    expect(world.loopbackHosts).toStrictEqual(fakeCoinbaseLiveHosts);
    expect(statSync(world.stateDirectory).isDirectory()).toBe(true);
    expect(readFileSync(world.hostsFile, 'utf8')).toContain(
      `${world.loopbackAddress} ${coinbaseHostFor('live_rail', 'brokerage').host}`,
    );
    expect(await Effect.runPromise(readCoinbaseFixtureRecord(world.stateDirectory))).toStrictEqual({
      requests: [],
      counters: { keyPermissions: 0, accounts: 0, snapshotsStarted: 0 },
    });
  });

  it('accepts a split listening announcement and exits cleanly after closing the exchange', () => {
    const directory = worldDirectory();
    const programPath = join(directory, 'split.mjs');
    const pidFile = join(directory, 'front.pid');
    writeFileSync(
      programPath,
      `
      import {writeFileSync} from 'node:fs';
      writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = (line) => {
        write(line.slice(0, 1) + ' '.repeat(256 * 1024));
        return write(line.slice(1));
      };
      await import(${JSON.stringify(frontProgram)});
    `,
    );
    const run = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import {readFileSync} from 'node:fs';
      import {openFakeCoinbaseWorld} from ${JSON.stringify(new URL('../dist/fake-coinbase/world.js', import.meta.url).href)};
      const world = await openFakeCoinbaseWorld({
        ...JSON.parse(readFileSync(0,'utf8')),
        signal: AbortSignal.timeout(10000),
      });
      await world.close();
      console.log(world.port);
      console.log(JSON.stringify(world.loopbackHosts));
      `,
      ],
      {
        encoding: 'utf8',
        env: isolatedChildEnvironment(),
        input: JSON.stringify(worldInput(directory, programPath)),
        timeout: 15000,
      },
    );
    expect(run.error).toBeUndefined();
    expect(run.signal).toBeNull();
    expect(run.status, run.stderr).toBe(0);
    const [port, hosts = 'null'] = run.stdout.trim().split('\n');
    expect(Number(port)).toBeGreaterThan(0);
    expect(JSON.parse(hosts)).toEqual(fakeCoinbaseLiveHosts);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(pid).toBeGreaterThan(0);
    expect(processRunning(pid)).toBe(false);
  });

  it('stops the exchange when the world closes', async () => {
    const world = await openWorld();

    await world.close();

    await expect(openWorld()).resolves.toMatchObject({ port: matching.any(Number) });
  });
});

describe('Fake Coinbase front stop', () => {
  const stopDeadlineMilliseconds = 250;
  const launcherProgram = `
    const { spawn } = require('node:child_process');
    const bound = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000);'], {
      stdio: 'ignore',
    });
    process.stdout.write(String(bound.pid) + '\\n');
  `;
  const started: ChildProcess[] = [];
  const announced: number[] = [];

  afterEach(() => {
    for (const child of started.splice(0)) if (child.exitCode === null) child.kill('SIGKILL');
    const leftover = announced.splice(0).map(String);
    if (leftover.length > 0)
      spawnSync(killCommand, ['-s', 'KILL', ...leftover], { stdio: 'ignore' });
  });

  const frontThatOutlivesItsLauncher = async (): Promise<{
    readonly front: ChildProcess;
    readonly pid: number;
  }> => {
    const front = spawn(process.execPath, ['-e', launcherProgram], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: isolatedChildEnvironment(),
    });
    started.push(front);
    const output = front.stdout;
    if (output === null) throw new Error('the launcher of this test announced nothing');
    const announcement = await new Promise<string>((resolve) => {
      output.once('data', (chunk: Buffer) => resolve(chunk.toString('utf8')));
    });
    const pid = Number(announcement.trim());
    announced.push(pid);
    return { front, pid };
  };

  it('ends the announced process, which the launcher it was started through does not own, when ending the input does not stop it', async () => {
    const { front, pid } = await frontThatOutlivesItsLauncher();

    await stopFront({ front, pid, elevate: [], deadlineMilliseconds: stopDeadlineMilliseconds });

    expect(processRunning(pid)).toBe(false);
    expect(front.exitCode).toBe(0);
  });

  it('does not signal an announced front after the expired cleanup deadline', async () => {
    const { front, pid } = await frontThatOutlivesItsLauncher();
    const request = {
      front,
      pid,
      elevate: [],
      deadlineMilliseconds: stopDeadlineMilliseconds,
      cleanupSignal: AbortSignal.abort(),
    };
    await expect(stopFront(request)).rejects.toMatchObject({ name: 'AbortError' });
    expect(processRunning(pid)).toBe(true);
  });

  it('fails naming the announced process when the kill does not end it', async () => {
    const { front, pid } = await frontThatOutlivesItsLauncher();
    const gone = spawn(process.execPath, ['-e', ''], {
      stdio: 'ignore',
      env: isolatedChildEnvironment(),
    });
    await once(gone, 'exit');

    await expect(
      stopFront({
        front,
        pid: gone.pid,
        elevate: [],
        deadlineMilliseconds: stopDeadlineMilliseconds,
      }),
    ).rejects.toThrow(`process ${String(gone.pid)}`);
    expect(processRunning(pid)).toBe(true);
  });

  const ignoringTermination = 'ignoring termination';
  const frontThatIgnoresTermination = (lifetimeMilliseconds: number): string =>
    `process.on('SIGTERM', () => undefined); process.stderr.write('${ignoringTermination}\\n'); setTimeout(() => undefined, ${String(lifetimeMilliseconds)});`;

  const announcedOn = (stream: NodeJS.ReadableStream | null): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (stream === null) {
        reject(new Error('the front of this test has no output to announce on'));
        return;
      }
      let announced = '';
      const onData = (chunk: Buffer) => {
        announced += chunk.toString('utf8');
        if (!announced.includes(ignoringTermination)) return;
        stream.off('data', onData);
        stream.off('end', onEnd);
        resolve();
      };
      const onEnd = () => {
        stream.off('data', onData);
        reject(
          new Error('the front ended its output before it announced that it ignores termination'),
        );
      };
      stream.on('data', onData);
      stream.once('end', onEnd);
    });

  const announcedInLog = (input: {
    directory: string;
    logPath: string;
    opening: Promise<unknown>;
    message?: string;
  }): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const announcedYet = (): boolean =>
        existsSync(input.logPath) &&
        readFileSync(input.logPath, 'utf8').includes(input.message ?? ignoringTermination);
      const finish = (outcome: () => void) => {
        watcher.close();
        outcome();
      };
      const watcher = watch(input.directory, () => {
        if (announcedYet()) finish(resolve);
      });
      void input.opening.then((settled) => {
        finish(() =>
          reject(
            new Error('the world settled before its front announced that it ignores termination', {
              cause: settled,
            }),
          ),
        );
      });
      if (announcedYet()) finish(resolve);
    });

  it('ends the process it started the front through when the front announced no process id', async () => {
    const front = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000);'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: isolatedChildEnvironment(),
    });
    started.push(front);
    await once(front, 'spawn');

    await stopFront({
      front,
      pid: undefined,
      elevate: [],
      deadlineMilliseconds: stopDeadlineMilliseconds,
    });

    expect(front.signalCode).toBe('SIGTERM');
  });

  it('fails naming the process it started the front through when that process survives a termination signal', async () => {
    const front = spawn(process.execPath, ['-e', frontThatIgnoresTermination(3_000)], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: isolatedChildEnvironment(),
    });
    started.push(front);
    await announcedOn(front.stderr);

    await expect(
      stopFront({
        front,
        pid: undefined,
        elevate: [],
        deadlineMilliseconds: stopDeadlineMilliseconds,
      }),
    ).rejects.toThrow(`process ${String(front.pid)}`);
    expect(front.exitCode).toBeNull();
  });

  it('cancels a stalled handshake during opening', async () => {
    const directory = worldDirectory();
    const program = join(directory, 'stall.cjs');
    writeFileSync(
      program,
      `
      const server = require('node:net').createServer(socket=>{
        socket.once('data',()=>process.stderr.write('handshake started'));
      });
      server.listen(0,'127.0.0.1',()=>process.stdout.write(JSON.stringify({kind:'listening',port:server.address().port,pid:process.pid})));
      process.stdin.resume().once('end',()=>server.close());
    `,
    );
    const run = new AbortController();
    const opening = openWorld({
      directory,
      programPath: program,
      signal: run.signal,
      loopbackAddress: '127.0.0.1',
    }).catch((cause: unknown) => cause);
    await announcedInLog({
      directory,
      logPath: join(directory, 'front.log'),
      opening,
      message: 'handshake started',
    });
    run.abort();
    const failure = await opening;
    expect(failure).toMatchObject({ name: 'AbortError' });
    expect(failure instanceof Error && failure.cause).toBe(run.signal.reason);
  });

  it('keeps the reason the world did not open when it cannot end a front that announced no process id', async () => {
    const directory = worldDirectory();
    const program = join(directory, 'stubborn-front.js');
    writeFileSync(program, frontThatIgnoresTermination(3_000));

    const run = new AbortController();
    const opening = openWorld({
      directory,
      programPath: program,
      signal: run.signal,
      stopDeadlineMilliseconds: stopDeadlineMilliseconds,
    }).then(
      (world) => world,
      (cause: unknown) => cause,
    );
    await announcedInLog({ directory, logPath: join(directory, 'front.log'), opening });
    run.abort();
    const failure: unknown = await opening;

    expect(failure).toBeInstanceOf(AggregateError);
    const reasons = failure instanceof AggregateError ? failure.errors : [];
    expect(reasons.map((reason: unknown) => String(reason))).toEqual([
      'Error: the run stopped before the fake Coinbase exchange listened',
      matching.stringContaining('did not end after a termination signal'),
    ]);
  });

  it('keeps the reason the run stopped when the run stopped before the world began waiting for the exchange', async () => {
    const directory = worldDirectory();
    const program = join(directory, 'quiet-front.js');
    writeFileSync(program, 'setTimeout(() => undefined, 3000);');

    await expect(
      openWorld({
        directory,
        programPath: program,
        signal: AbortSignal.abort(),
        stopDeadlineMilliseconds: stopDeadlineMilliseconds,
      }),
    ).rejects.toThrow('the run stopped before the fake Coinbase exchange listened');
  });

  it('records a front that could not be started in its log and needs no kill', async () => {
    const directory = worldDirectory();

    await expect(
      openWorld({ directory, elevate: [join(directory, 'no-such-elevation')] }),
    ).rejects.toThrow('could not be started');

    expect(readFileSync(join(directory, 'front.log'), 'utf8')).toContain('front-failed');
  });
});

describe('Fake Coinbase launch plan', () => {
  it('runs the daemon launcher through a private mount namespace without elevation when already root, passing the clock of the run as an argument to Node', () => {
    expect(
      namespaceDaemonLaunch({
        elevate: [],
        nodeExecutable: '/usr/bin/node',
        programPath: '/work/launcher.js',
        planPath: '/work/plan.json',
      }),
    ).toStrictEqual({
      command: 'unshare',
      args: [
        '--mount',
        '--propagation',
        'private',
        '/usr/bin/node',
        '--require',
        testClockPreload,
        '/work/launcher.js',
        '/work/plan.json',
      ],
    });
  });

  it('takes root through the elevation command when the run is not root', () => {
    expect(
      namespaceDaemonLaunch({
        elevate: ['sudo', '-n'],
        nodeExecutable: '/usr/bin/node',
        programPath: '/work/launcher.js',
        planPath: '/work/plan.json',
      }),
    ).toStrictEqual({
      command: 'sudo',
      args: [
        '-n',
        'unshare',
        '--mount',
        '--propagation',
        'private',
        '/usr/bin/node',
        '--require',
        testClockPreload,
        '/work/launcher.js',
        '/work/plan.json',
      ],
    });
  });
});

describe('Fake Coinbase host capability', () => {
  it('names the missing command when the host cannot make a mount namespace', () => {
    const capability = hostRedirectCapability({
      uid: 1000,
      commands: [...namespaceCommands],
      locate: (command) => command !== 'unshare',
      canElevate: () => true,
      context: 'ci',
      optIn: false,
    });

    expect(capability).toStrictEqual({
      kind: 'unavailable',
      detail: 'unshare is not on PATH, and the fake Coinbase exchange needs it',
    });
  });

  it('names the elevation it cannot take when the run is not root', () => {
    const capability = hostRedirectCapability({
      uid: 1000,
      commands: [...namespaceCommands],
      locate: () => true,
      canElevate: () => false,
      context: 'ci',
      optIn: false,
    });

    expect(capability.kind).toBe('unavailable');
    expect(capability.kind === 'unavailable' ? capability.detail : '').toContain('sudo -n');
  });

  it('needs no elevation when the run is already root, and still starts its programs with only a fixed system PATH', () => {
    expect(
      hostRedirectCapability({
        uid: 0,
        commands: [...namespaceCommands],
        locate: () => true,
        canElevate: () => false,
        context: 'local',
        optIn: false,
      }),
    ).toStrictEqual({ kind: 'available', elevate: ['env', '-i', `PATH=${privilegedPath}`] });
  });

  it('takes no root on the machine of a local run that did not ask for it, and names the variable that asks', () => {
    const asked: string[] = [];
    const capability = hostRedirectCapability({
      uid: 1000,
      commands: [...namespaceCommands],
      locate: () => true,
      canElevate: () => {
        asked.push('sudo');
        return true;
      },
      context: 'local',
      optIn: false,
    });

    expect(asked).toEqual([]);
    expect(capability.kind).toBe('unavailable');
    expect(capability.kind === 'unavailable' ? capability.detail : '').toContain(
      `Set ${elevationOptInVariable}=1`,
    );
  });

  it('elevates a local run that asked for root with sudo into an environment that holds only a fixed system PATH', () => {
    expect(
      hostRedirectCapability({
        uid: 1000,
        commands: [...namespaceCommands],
        locate: () => true,
        canElevate: () => true,
        context: 'local',
        optIn: true,
      }),
    ).toStrictEqual({
      kind: 'available',
      elevate: ['sudo', '-n', 'env', '-i', `PATH=${privilegedPath}`],
    });
  });

  it('elevates a run in continuous integration, whose machine the run owns, without the variable', () => {
    expect(
      hostRedirectCapability({
        uid: 1000,
        commands: [...namespaceCommands],
        locate: () => true,
        canElevate: () => true,
        context: 'ci',
        optIn: false,
      }),
    ).toStrictEqual({
      kind: 'available',
      elevate: ['sudo', '-n', 'env', '-i', `PATH=${privilegedPath}`],
    });
  });

  it('starts a Node program on the clock the run reads, with none of the Node options of the run, through a sudo that keeps every variable it is given', () => {
    const directory = worldDirectory();
    const fakeSudo = join(directory, 'sudo');
    writeFileSync(fakeSudo, '#!/bin/sh\nwhile [ "${1#-}" != "$1" ]; do shift; done\nexec "$@"\n');
    chmodSync(fakeSudo, 0o755);
    const elevation = hostRedirectCapability({
      uid: 1000,
      commands: [],
      locate: () => true,
      canElevate: () => true,
      context: 'ci',
      optIn: false,
    });

    const run = elevatedReading({
      elevate: elevation.kind === 'available' ? elevation.elevate : [],
      env: {
        ...isolatedChildEnvironment(),
        PATH: `${directory}:${process.env.PATH ?? ''}`,
        NODE_OPTIONS: '--max-old-space-size=4096',
      },
    });

    expect(run.stderr).toBe('');
    expect(run.options).toBe('');
    expect(run.reading).toBeGreaterThanOrEqual(run.before);
    expect(run.reading).toBeLessThanOrEqual(run.after);
  });

  it('starts a Node program on the clock the run reads, with none of the Node options of the run, when it takes root through the elevation a run without root takes', (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: runWithoutRootElevation().kind === 'available',
      reason:
        'this machine gives a run without root no way to take root with sudo and no password, or this run did not ask for it',
    });
    const capability = runWithoutRootElevation();

    const run = elevatedReading({
      elevate: capability.kind === 'available' ? capability.elevate : [],
      env: {
        ...isolatedChildEnvironment(),
        PATH: process.env.PATH ?? '',
        NODE_OPTIONS: '--max-old-space-size=4096',
      },
    });

    expect(run.stderr).toBe('');
    expect(run.options).toBe('');
    expect(run.reading).toBeGreaterThanOrEqual(run.before);
    expect(run.reading).toBeLessThanOrEqual(run.after);
  });

  it('reads the asked-for root from the environment of the run', () => {
    expect(elevationOptIn({ [elevationOptInVariable]: '1' })).toBe(true);
    expect(elevationOptIn({ [elevationOptInVariable]: 'yes' })).toBe(false);
    expect(elevationOptIn({})).toBe(false);
  });

  it('reads the commands it needs from PATH', () => {
    expect(commandOnPath('node', '/nowhere-at-all')).toBe(false);
  });
});

describe('Fake Coinbase programs that read another clock than the verifier', () => {
  const plannedOnAnotherClock = (): number => Date.now() + 2 * clockAgreementMilliseconds;

  const startedOn = (program: string, configuration: unknown) => {
    const directory = worldDirectory();
    const path = join(directory, 'configuration.json');
    writeFileSync(path, JSON.stringify(configuration), { mode: 0o600 });
    return spawnSync(process.execPath, [program, path], {
      encoding: 'utf8',
      env: isolatedChildEnvironment(),
      timeout: 30_000,
    });
  };

  it('refuses to start the front before it binds a port, naming the time the verifier planned it', () => {
    const plannedAt = plannedOnAnotherClock();
    const started = startedOn(frontProgram, {
      bindAddress: '127.0.0.1',
      port: 0,
      certificatePath: '/nowhere/certificate.pem',
      privateKeyPath: '/nowhere/key.pem',
      stateDirectory: '/nowhere/state',
      exchangeConfigurationPath: '/nowhere/exchange.json',
      uid: process.getuid?.() ?? 0,
      gid: process.getgid?.() ?? 0,
      plannedAt,
    });

    expect(started.status).toBe(74);
    expect(started.stdout).toBe('');
    expect(started.stderr).toContain(new Date(plannedAt).toISOString());
    expect(started.stderr).toContain('must read one clock');
  });

  it('refuses to start the namespace daemon launcher before it mounts anything, naming the time the verifier planned it', () => {
    const plannedAt = plannedOnAnotherClock();
    const started = startedOn(namespaceDaemonProgram, {
      hostsFile: '/nowhere/hosts',
      loopbackHosts: ['api.coinbase.com'],
      loopbackAddress: '127.0.0.1',
      uid: process.getuid?.() ?? 0,
      gid: process.getgid?.() ?? 0,
      unlockPassphraseFile: '/nowhere/passphrase',
      unlockDescriptor: 3,
      admission: null,
      pidFile: '/nowhere/daemon.pid',
      stdoutLog: '/nowhere/stdout.log',
      stderrLog: '/nowhere/stderr.log',
      command: '/nowhere/daemon',
      args: [],
      environment: {},
      plannedAt,
    });

    expect(started.status).toBe(74);
    expect(started.stderr).toContain(new Date(plannedAt).toISOString());
    expect(started.stderr).toContain('must read one clock');
  });
});
