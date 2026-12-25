import {
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  processRunning,
  recordProcess,
  signalProcess,
  signalProcessGroup,
} from '@stendar/control/resources/process-signal';
import { Effect } from 'effect';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  DaemonHold,
  lookForDaemonBesideService,
  type HelperLaunch,
  type NoDaemon,
} from '@stendar/client-protocol/no-daemon';
import { requireLane } from '../../../tests/applicability.js';
import { inTheWaySentence } from '../src/integration/daemon-occupied.js';
import { ReleaseFilesMissing } from '../src/release/internal-program.js';
import { holdDaemonLock } from './daemon-lock-holder.js';
import { elevation, lockHelper } from './daemon-fixtures.js';

const ownAccount = process.getuid?.() ?? -1;

const placeOfService = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-service-lock-'));
  onTestFinished(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const place = {
    configDirectory: path.join(root, 'config'),
    stateDirectory: path.join(root, 'state'),
    socketPath: path.join(root, 'runtime.sock'),
  };
  mkdirSync(place.stateDirectory, { mode: 0o700 });
  return { place, lock: path.join(place.stateDirectory, 'occupancy.sqlite') };
};

const whileHeld = <T>(
  place: ReturnType<typeof placeOfService>['place'],
  work: (held: NoDaemon) => Promise<T> | T,
  options: {
    readonly helper?: HelperLaunch;
    readonly superuser?: number;
    readonly unit?: () => Promise<{ readonly kind: 'no' } | { readonly kind: 'service-runs' }>;
  } = {},
) =>
  DaemonHold.onService<{ readonly kind: 'service-runs' }>({
    place,
    superuser: options.superuser ?? -1,
    helper: options.helper ?? lockHelper,
    unit: options.unit ?? (async () => ({ kind: 'no' })),
  }).settledWhileNoDaemonRuns(work);

const childrenOf = (pid: number): readonly number[] =>
  readFileSync(`/proc/${String(pid)}/task/${String(pid)}/children`, 'utf8')
    .trim()
    .split(' ')
    .filter((child) => child !== '')
    .map(Number);

const descendantsOf = (pid: number): readonly number[] =>
  childrenOf(pid).flatMap((child) => [child, ...descendantsOf(child)]);

const childrenOfThisProcess = (): readonly number[] => childrenOf(process.pid);

const saying =
  (text: string, after = 'process.stdin.resume()'): HelperLaunch =>
  () => ({
    command: process.execPath,
    args: ['-e', `process.stdout.write(${JSON.stringify(text)});${after}`, '--'],
  });

describe('the socket of the system service', () => {
  it.each([
    { owner: 'the service account', superuser: -1, contacts: 1, kind: 'socket-answers' },
    { owner: 'another account', superuser: ownAccount, contacts: 0, kind: 'socket-unsettled' },
  ])(
    'is contacted $contacts times when it belongs to $owner, and is in the way either way',
    async ({ superuser, contacts, kind }) => {
      const { place } = placeOfService();
      let contacted = 0;
      const server = createServer((contact) => {
        contacted += 1;
        contact.destroy();
      });
      server.listen(place.socketPath);
      await once(server, 'listening');
      onTestFinished(() => {
        server.close();
      });

      expect(await whileHeld(place, () => 'done', { superuser })).toMatchObject({
        kind: 'occupied',
        occupied: { kind: 'service-socket', socket: { kind, path: place.socketPath } },
      });
      expect(contacted).toBe(contacts);
    },
  );
});

describe('the lock of the system service', () => {
  it('is held by a helper process while systemd is asked and until the work ends, and nothing is left behind', async () => {
    const { place } = placeOfService();
    const looks: Record<string, string> = {};
    const look = async (when: string) => {
      const found = await lookForDaemonBesideService({ place, helper: lockHelper });
      looks[when] = found?.kind === 'service-lock' ? found.lock.kind : (found?.kind ?? 'free');
    };

    const held = await whileHeld(
      place,
      async () => {
        await look('during the work');
        return childrenOfThisProcess().length;
      },
      {
        unit: async () => {
          await look('while systemd is asked');
          return { kind: 'no' };
        },
      },
    );
    await look('afterwards');

    expect(held).toEqual({ kind: 'done', value: 1 });
    expect(looks).toEqual({
      'while systemd is asked': 'lock-held',
      'during the work': 'lock-held',
      afterwards: 'free',
    });
    expect(childrenOfThisProcess()).toEqual([]);
    expect(readdirSync(place.stateDirectory)).toEqual([]);
  });

  it('is free before the work hands over to the service', async () => {
    const { place } = placeOfService();

    const outcome = await whileHeld(place, async (held) => {
      await Effect.runPromise(held.launch({ kind: 'service-start' }, () => Effect.void));
      return {
        children: childrenOfThisProcess(),
        lock: await lookForDaemonBesideService({ place, helper: lockHelper }),
      };
    });

    expect(outcome).toEqual({ kind: 'done', value: { children: [], lock: undefined } });
  });

  it('is not taken while another process holds it or while the service runs', async () => {
    const { place, lock } = placeOfService();
    const running = async () => ({ kind: 'service-runs' as const });
    expect(await whileHeld(place, () => 'done', { unit: running })).toMatchObject({
      kind: 'occupied',
      occupied: { kind: 'service-runs' },
    });
    await holdDaemonLock(place.stateDirectory);

    expect(await whileHeld(place, () => 'done')).toMatchObject({
      kind: 'occupied',
      occupied: { kind: 'service-lock', lock: { kind: 'lock-held', path: lock } },
    });
    expect(childrenOfThisProcess()).toHaveLength(1);
  });

  it.each([
    [
      'the helper ends',
      () => {
        for (const pid of childrenOfThisProcess()) {
          const helper = recordProcess(pid);
          if (helper !== undefined) signalProcess(helper, 'SIGKILL');
        }
      },
    ],
    [
      'the file is replaced',
      (lock: string) => {
        writeFileSync(`${lock}.new`, '');
        renameSync(`${lock}.new`, lock);
      },
    ],
    [
      'the file becomes a link to the locked one',
      (lock: string) => {
        renameSync(lock, `${lock}.moved`);
        symlinkSync(`${lock}.moved`, lock);
      },
    ],
    [
      'its directory becomes a link to itself',
      (lock: string) => {
        const state = path.dirname(lock);
        renameSync(state, `${state}.moved`);
        symlinkSync(state, state);
      },
    ],
  ])('no longer covers a write once %s', async (_label, change) => {
    const { place, lock } = placeOfService();

    await whileHeld(place, async (held) => {
      held.requireHeld();
      change(lock);
      await expect
        .poll(() => {
          try {
            held.requireHeld();
            return 'held';
          } catch (cause) {
            return cause instanceof Error ? cause.name : 'unknown';
          }
        })
        .toBe('DaemonLockLost');
    });
  });

  it('is neither taken nor called free while the path to its directory cannot be read, and the holder keeps it', async () => {
    const { place, lock } = placeOfService();
    const holder = await holdDaemonLock(place.stateDirectory);
    const elsewhere = `${place.stateDirectory}-elsewhere`;
    renameSync(place.stateDirectory, elsewhere);
    symlinkSync(place.stateDirectory, place.stateDirectory);
    const inside = { ...place, stateDirectory: path.join(place.stateDirectory, 'inner') };
    const unreadable = {
      kind: 'service-lock',
      lock: {
        kind: 'lock-unreadable',
        path: path.join(inside.stateDirectory, path.basename(lock)),
        fault: 'unreachable',
      },
    };
    let worked = false;

    const outcome = await whileHeld(inside, () => {
      worked = true;
    });

    expect(outcome).toMatchObject({ kind: 'occupied', occupied: unreadable });
    expect(worked).toBe(false);
    expect(await lookForDaemonBesideService({ place: inside, helper: lockHelper })).toMatchObject(
      unreadable,
    );
    expect(holder.runs()).toBe(true);
    rmSync(place.stateDirectory);
    renameSync(elsewhere, place.stateDirectory);
  });

  it.each([
    ['a link', (lock: string) => symlinkSync('/dev/null', lock), 'not-a-file'],
    ['a directory', (lock: string) => mkdirSync(lock), 'not-a-file'],
    [
      'a damaged file',
      (lock: string) => writeFileSync(lock, 'not a database '.repeat(900), { mode: 0o600 }),
      'unusable',
    ],
  ])('cannot be told when %s is at its path', async (_label, place_, fault) => {
    const { place, lock } = placeOfService();
    place_(lock);
    const unreadable = {
      kind: 'service-lock',
      lock: { kind: 'lock-unreadable', path: lock, fault },
    };

    expect(await whileHeld(place, () => 'done')).toMatchObject({
      kind: 'occupied',
      occupied: unreadable,
    });
    expect(await lookForDaemonBesideService({ place, helper: lockHelper })).toMatchObject(
      unreadable,
    );
    expect(childrenOfThisProcess()).toEqual([]);
  });

  it.each([
    [
      'a link to the real one',
      (state: string) => {
        renameSync(state, `${state}-moved`);
        symlinkSync(`${state}-moved`, state);
      },
    ],
    [
      'a file',
      (state: string) => {
        rmSync(state, { recursive: true });
        writeFileSync(state, '');
      },
    ],
  ])(
    'cannot be told when its directory is %s, and the step names the directory',
    async (_label, change) => {
      const { place, lock } = placeOfService();
      change(place.stateDirectory);
      const unreadable = {
        kind: 'lock-unreadable' as const,
        path: lock,
        detail: 'its directory is a link or no directory at all',
        fault: 'not-a-directory' as const,
      };

      expect(await whileHeld(place, () => 'done')).toMatchObject({
        kind: 'occupied',
        occupied: { kind: 'service-lock', lock: unreadable },
      });
      expect(await lookForDaemonBesideService({ place, helper: lockHelper })).toEqual({
        kind: 'service-lock',
        lock: unreadable,
      });
      expect(inTheWaySentence({ kind: 'service-lock', lock: unreadable }, 'linux')).toContain(
        `. Put the real directory at ${place.stateDirectory}, with no link in its place.`,
      );
      expect(childrenOfThisProcess()).toEqual([]);
    },
  );

  it.each([
    ['says nothing and ends', saying('', 'undefined')],
    ['says more than its answer', saying('busy\nheld 1:1\n')],
    ['talks without an end of line', saying('x'.repeat(1_000))],
  ])('cannot be told when the helper %s', async (_label, helper) => {
    const { place, lock } = placeOfService();

    expect(await whileHeld(place, () => 'done', { helper })).toMatchObject({
      kind: 'occupied',
      occupied: { kind: 'service-lock', lock: { kind: 'lock-unreadable', path: lock } },
    });
    expect(childrenOfThisProcess()).toEqual([]);
  });

  it.each([
    ['names a file that is no longer there', saying('held 1:1\n')],
    ['finds that the file goes away while it opens it', saying('lost\n')],
  ])('counts as lost when the helper %s', async (_label, helper) => {
    const { place, lock } = placeOfService();
    const lost = { kind: 'lock-lost', path: lock, detail: 'its file was removed or replaced' };

    expect(await whileHeld(place, () => 'done', { helper })).toMatchObject({
      kind: 'occupied',
      occupied: lost,
    });
    expect(childrenOfThisProcess()).toEqual([]);
  });

  it.each<[string, HelperLaunch]>([
    ['is missing', () => ({ command: '/nonexistent/stendar', args: [] })],
    [
      'belongs to an incomplete release',
      () => {
        throw new ReleaseFilesMissing('the README is missing');
      },
    ],
  ])('leaves the file in place when the program of the helper %s', async (_label, helper) => {
    const { place, lock } = placeOfService();
    const occupied = { kind: 'lock-unreadable' as const, path: lock, fault: 'not-asked' as const };

    const outcome = await whileHeld(place, () => 'done', { helper });

    const beside = { kind: 'service-lock', lock: occupied };
    expect(outcome).toMatchObject({ kind: 'occupied', occupied: beside });
    expect(await lookForDaemonBesideService({ place, helper })).toMatchObject(beside);
    expect(
      inTheWaySentence({ kind: 'service-lock', lock: { ...occupied, detail: '' } }, 'linux'),
    ).toContain('. Leave that file in place. ');
  });

  it.each([
    ['is killed before it answers', saying('', "process.kill(process.pid, 'SIGKILL')")],
    [
      'is killed in the middle of its answer',
      saying('held 1', "process.kill(process.pid, 'SIGKILL')"),
    ],
    ['closes its output in the middle of its answer', saying('held 1', 'process.exitCode = 0')],
  ])('counts as lost when the helper %s', async (_label, helper) => {
    const { place, lock } = placeOfService();
    const lost = { kind: 'lock-lost', path: lock, detail: 'the process that locks it was ended' };

    expect(await whileHeld(place, () => 'done', { helper })).toMatchObject({
      kind: 'occupied',
      occupied: lost,
    });
    expect(childrenOfThisProcess()).toEqual([]);
  });

  it('counts as lost when its directory goes away before the helper looks', async () => {
    const { place, lock } = placeOfService();

    const outcome = await whileHeld(place, () => 'done', {
      helper: () => {
        rmSync(place.stateDirectory, { recursive: true });
        return lockHelper();
      },
    });

    expect(outcome).toMatchObject({
      kind: 'occupied',
      occupied: { kind: 'lock-lost', path: lock },
    });
    expect(existsSync(place.stateDirectory)).toBe(false);
  });

  it('names no file to remove when the helper cannot make one', async () => {
    const { place, lock } = placeOfService();
    const occupied = { kind: 'lock-unreadable' as const, path: lock, fault: 'unanswered' as const };

    const outcome = await whileHeld(place, () => 'done', {
      helper: saying('', 'process.exitCode = 1'),
    });

    expect(outcome).toMatchObject({
      kind: 'occupied',
      occupied: { kind: 'service-lock', lock: occupied },
    });
    expect(
      inTheWaySentence({ kind: 'service-lock', lock: { ...occupied, detail: '' } }, 'linux'),
    ).toContain(
      `. Check that the owner of ${place.stateDirectory} can write there and that the disk has space.`,
    );
  });

  it('no longer covers a write once the helper says more than its answer', async () => {
    const { place, lock } = placeOfService();
    writeFileSync(lock, '', { mode: 0o600 });
    const { dev, ino } = lstatSync(lock, { bigint: true });
    const talkative = saying(
      `held ${String(dev)}:${String(ino)}\n`,
      "process.stdin.once('data', () => process.stdout.write('more')); setTimeout(() => process.stdout.write('more'), 300)",
    );

    await whileHeld(
      place,
      async (held) => {
        held.requireHeld();
        await expect
          .poll(() => {
            try {
              held.requireHeld();
              return 'held';
            } catch (cause) {
              return cause instanceof Error ? cause.name : 'unknown';
            }
          })
          .toBe('DaemonLockLost');
        expect(childrenOfThisProcess()).toHaveLength(1);
      },
      { helper: talkative },
    );
  });

  it('is let go, and its new file removed, when Ctrl-C ends the command at the terminal', async () => {
    const { place } = placeOfService();
    const { command, args } = lockHelper();
    const program = `
import { DaemonHold } from '@stendar/client-protocol/no-daemon';
const place = ${JSON.stringify(place)};
const helper = () => (${JSON.stringify({ command, args })});
const hold = DaemonHold.onService({ place, helper, unit: async () => ({ kind: 'no' }) });
await hold.settledWhileNoDaemonRuns(() => new Promise(() => {
  process.stdout.write('held');
  process.stdin.resume();
}));`;
    const holder = spawn(process.execPath, ['--input-type=module', '-e', program], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      detached: true,
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const exited = once(holder, 'exit');
    await once(holder.stdout, 'data');
    const group = recordProcess(holder.pid ?? 0);
    if (group === undefined) throw new Error('the command does not run');
    const helpers = childrenOf(group.pid);
    expect(helpers).toHaveLength(1);
    expect(readdirSync(place.stateDirectory)).toEqual(['occupancy.sqlite']);

    signalProcessGroup(group, 'SIGINT');

    await exited;
    await expect.poll(() => helpers.map(processRunning)).toEqual([false]);
    expect(readdirSync(place.stateDirectory)).toEqual([]);
  });

  it('is taken by a process that root starts and that has become the owner of the state directory for good', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: elevation !== undefined,
      reason: 'only root can start a process that changes its account',
    });
    const { place, lock } = placeOfService();
    const isRoot = process.getuid?.() === 0;
    const account = isRoot ? 65_534 : (process.getuid?.() ?? 0);
    const group = isRoot ? 65_534 : (process.getgid?.() ?? 0);
    chownSync(path.dirname(place.stateDirectory), account, group);
    chownSync(place.stateDirectory, account, group);
    const [command = process.execPath, ...args] = [
      ...(elevation ?? []),
      lockHelper().command,
      ...lockHelper().args,
    ];

    const outcome = await whileHeld(
      place,
      () => {
        const helper = descendantsOf(process.pid).at(-1) ?? 0;
        const lines = readFileSync(`/proc/${String(helper)}/status`, 'utf8').split('\n');
        const fields = ['Uid', 'Gid', 'Groups', 'CapEff', 'CapPrm'].map((name) =>
          lines
            .find((line) => line.startsWith(`${name}:`))
            ?.slice(name.length + 1)
            .trim(),
        );
        return { fields, owner: lstatSync(lock).uid };
      },
      { helper: () => ({ command, args }) },
    );

    const four = (id: number) => Array.from({ length: 4 }, () => String(id)).join('\t');
    expect(outcome).toEqual({
      kind: 'done',
      value: {
        fields: [four(account), four(group), '', '0'.repeat(16), '0'.repeat(16)],
        owner: account,
      },
    });
  });
});

describe('a hold that is interrupted', () => {
  it('ends its helper', async () => {
    const { place } = placeOfService();
    const controller = new AbortController();
    const running = Effect.runPromise(
      DaemonHold.onService({
        place,
        helper: lockHelper,
        unit: async () => ({ kind: 'no' }),
      }).whileNoDaemonRuns(() =>
        Effect.sync(() => {
          controller.abort();
        }).pipe(Effect.andThen(Effect.never)),
      ),
      { signal: controller.signal },
    );

    await expect(running).rejects.toThrow();
    await expect.poll(childrenOfThisProcess).toEqual([]);
  });
});
