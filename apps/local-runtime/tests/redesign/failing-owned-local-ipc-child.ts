import { hasSubscribers } from 'node:diagnostics_channel';
import { addAbortListener, EventEmitter, once } from 'node:events';
import { readdir } from 'node:fs/promises';
import type { Server, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { describe, expect, it, vi, type TestContext } from 'vitest';
import {
  createTlsLocalIpcClientProtocolListener,
  type TlsLocalIpcClientProtocolListenerOptions,
} from '../../src/adapters/client-protocol-listener.js';
import * as ownedResources from '../../../../tests/owned-resources.js';
import {
  openConnection,
  openFakeClock,
  openServer,
  openSocket,
  openTlsServer,
  owned,
  ownedNow,
  temporaryDirectory,
  type OwningTest,
} from '../../../../tests/owned-resources.js';
import { listenerTestOptions } from '../fixtures/redesign/client-protocol-listener.js';
import * as ownedLocalIpc from '../fixtures/redesign/owned-local-ipc.js';
import {
  elapsed,
  fetchOverLocalIpc,
  openClient,
  openClosable,
  openInterval,
  openListener,
  openListenerAt,
  openTimer,
  openTransport,
  openClosingWatch,
  replaceListener,
  watchConnections,
  within,
  withinTurns,
} from '../fixtures/redesign/owned-local-ipc.js';
import {
  connectToLocalIpc,
  createTlsListenerIdentity,
} from '../fixtures/redesign/tls-local-ipc-listener.js';

const openHandles = (kind: string): number =>
  process.getActiveResourcesInfo().filter((resource) => resource === kind).length;

const pipesOfTheTestRunner = openHandles('PipeWrap');

const opened = {
  starts: 0,
  ticks: 0,
  clientsLeftOpen: 0,
  runningCloses: 0,
  lateRuns: 0,
};

const temporaryDirectories = async (): Promise<readonly string[]> =>
  (await readdir(tmpdir())).filter((name) => name.startsWith('stendar-'));

const never = new Promise<never>(() => undefined);

const signalled = () => {
  let signal = (): void => undefined;
  const happened = new Promise<void>((resolve) => {
    signal = resolve;
  });
  return { happened, signal: () => signal() };
};

const openOneOfEach = async (test: OwningTest) => {
  const directory = await temporaryDirectory(test, 'stendar-owned-failure-');
  const silentPath = join(directory, 'silent.sock');
  const silent = await openServer(test, silentPath);
  const { secureContext } = await createTlsListenerIdentity();
  const options = {
    ...listenerTestOptions({ requestTimeoutMs: 60_000, handlerDeadlineMs: 120_000 }),
    socketPath: join(directory, 'ipc', 'runtime.sock'),
    get socketAccess() {
      opened.starts += 1;
      return 'owner' as const;
    },
    secureContext,
  };
  const clients: Socket[] = [];
  opened.clientsLeftOpen = Number.NaN;
  test.onTestFinished(() => {
    opened.clientsLeftOpen = clients.filter((client) => !client.destroyed).length;
  });
  const listener = await openListenerAt(test, {
    ...options,
    socketPath: join(directory, 'ipc', 'first.sock'),
  });
  clients.push(openConnection(test, silentPath), openClient(test, listener.socketPath));
  openInterval(
    test,
    () => {
      opened.ticks += 1;
    },
    1,
  );
  await Promise.all([
    once(silent, 'connection'),
    ...clients.map((client) => once(client, 'connect')),
  ]);
  return { directory, options, silentPath };
};

const runningListenerWhoseCloseFails = (
  test: OwningTest,
  options: TlsLocalIpcClientProtocolListenerOptions,
  closeFails: () => Promise<void>,
) => {
  opened.runningCloses = 0;
  return openClosable(test, async () => {
    const listener = await createTlsLocalIpcClientProtocolListener(options);
    return {
      close: async () => {
        opened.runningCloses += 1;
        if (opened.runningCloses > 1) return listener.close();
        await closeFails();
        throw Object.assign(new Error('the shutdown failed'), { name: 'AbortError' });
      },
    };
  });
};

const aborted = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    addAbortListener(signal, () => {
      resolve();
    });
  });

const leavesNothingOpen = (): void => {
  it('leaves nothing open', async (test) => {
    const { starts, ticks } = opened;
    await within(test, 20, () => never);
    expect(opened.clientsLeftOpen).toBe(0);
    expect(vi.isFakeTimers()).toBe(false);
    await expect(temporaryDirectories()).resolves.toEqual([]);
    await expect.poll(() => openHandles('PipeWrap')).toBe(pipesOfTheTestRunner);
    expect(opened).toMatchObject({ starts, ticks });
  });
};

describe('a listener whose shutdown fails while its replacement is still starting', () => {
  it('fails', async (test) => {
    const { options } = await openOneOfEach(test);
    const running = await runningListenerWhoseCloseFails(test, options, async () => {
      const startsBefore = opened.starts;
      await expect.poll(() => opened.starts).toBeGreaterThan(startsBefore + 1);
    });
    const replacement = await replaceListener(test, running, options);
    expect(replacement.socketPath).toBe(options.socketPath);
  });
  leavesNothingOpen();
  it('closes the listener again', () => {
    expect(opened.runningCloses).toBe(2);
  });
});

describe('a restart whose failure the test expects', () => {
  it('stops retrying and reports nothing more', async (test) => {
    const { options } = await openOneOfEach(test);
    const running = await runningListenerWhoseCloseFails(test, options, () => elapsed(test, 20));
    await expect(replaceListener(test, running, options)).rejects.toThrow('the shutdown failed');
    await elapsed(test, 20);
    const startsAfterFailure = opened.starts;
    await elapsed(test, 20);
    expect(opened.starts).toBe(startsAfterFailure);
  });
  leavesNothingOpen();
  it('closes the listener again', () => {
    expect(opened.runningCloses).toBe(2);
  });
});

describe('a restart whose shutdown and replacement fail at the same time', () => {
  it('fails', async (test) => {
    const { options } = await openOneOfEach(test);
    const running = await runningListenerWhoseCloseFails(test, options, () => Promise.resolve());
    const replacement = await replaceListener(test, running, {
      ...options,
      get maximumWaitMs(): number {
        throw new Error('the replacement failed');
      },
    });
    expect(replacement.socketPath).toBe(options.socketPath);
  });
  leavesNothingOpen();
});

describe('a check that fails before anything awaits a restart', () => {
  it('fails', async (test) => {
    const { options } = await openOneOfEach(test);
    void replaceListener(test, await openListenerAt(test, options), options);
    void openListener(test, listenerTestOptions());
    expect.fail('the check failed');
  });
  leavesNothingOpen();
});

describe('a replacement that fails while it retries, while the shutdown still runs', () => {
  it('fails', async (test) => {
    const { options } = await openOneOfEach(test);
    const testEnds = signalled();
    const running = await runningListenerWhoseCloseFails(test, options, () => testEnds.happened);
    const startsBefore = opened.starts;
    const restart = replaceListener(test, running, {
      ...options,
      get socketAccess() {
        if (opened.starts === startsBefore + 2) throw new Error('the replacement failed');
        return options.socketAccess;
      },
    });
    test.onTestFinished(testEnds.signal);
    expect((await restart).socketPath).toBe(options.socketPath);
  });
  leavesNothingOpen();
  it('closes the listener again', () => {
    expect(opened.runningCloses).toBe(2);
  });
});

describe('a replacement whose failure the test expects, before the shutdown fails too', () => {
  it('fails', async (test) => {
    const { options } = await openOneOfEach(test);
    const replacementFailed = signalled();
    const running = await runningListenerWhoseCloseFails(
      test,
      options,
      () => replacementFailed.happened,
    );
    const restart = replaceListener(test, running, {
      ...options,
      get maximumWaitMs(): number {
        throw new Error('the replacement failed');
      },
    });
    await expect(restart).rejects.toThrow('the replacement failed');
    replacementFailed.signal();
    await elapsed(test, 20);
  });
  leavesNothingOpen();
});

describe('a restart that still runs when its test times out', () => {
  it('fails', { timeout: 300 }, async (test) => {
    const { options } = await openOneOfEach(test);
    const testEnds = signalled();
    const running = await runningListenerWhoseCloseFails(test, options, () => testEnds.happened);
    const restart = replaceListener(test, running, options);
    test.onTestFinished(testEnds.signal);
    expect((await restart).socketPath).toBe(options.socketPath);
  });
  leavesNothingOpen();
  it('closes the listener again', () => {
    expect(opened.runningCloses).toBe(2);
  });
});

describe('a check that fails before two closes that then fail', () => {
  it('fails', async (test) => {
    await openOneOfEach(test);
    const testEnds = signalled();
    let closes = 0;
    const closable = await openClosable(test, async () => ({
      close: async () => {
        closes += 1;
        const attempt = closes;
        await testEnds.happened;
        throw new Error(`close ${String(attempt)} failed`);
      },
    }));
    void closable.close();
    void closable.close();
    test.onTestFinished(testEnds.signal);
    expect.fail('the check failed');
  });
  leavesNothingOpen();
});

describe('a check that fails in the same moment as a close', () => {
  it('fails', async (test) => {
    let closes = 0;
    const closable = await openClosable(test, async () => ({
      close: async () => {
        closes += 1;
        if (closes === 1) throw new Error('the close failed');
      },
    }));
    void closable.close();
    expect.fail('the check failed');
  });
});

describe('a check that fails before two openings that then fail', () => {
  it('fails', async (test) => {
    await openOneOfEach(test);
    for (const opening of ['first', 'second'])
      void owned(
        test,
        async (testFinished) => {
          await aborted(testFinished);
          throw new Error(`the ${opening} opening failed`);
        },
        () => undefined,
      );
    void owned(
      test,
      (signal) => once(new EventEmitter(), 'never', { signal }),
      () => undefined,
    );
    expect.fail('the check failed');
  });
  leavesNothingOpen();
});

describe('work that fails with a loop of causes after its test', () => {
  it.for([1, 2, 3])('is reported when the loop has %i errors', (length, test) => {
    const first = new Error('the first of the loop');
    let last = first;
    for (let more = 1; more < length; more += 1) last = new Error('another', { cause: last });
    first.cause = last;
    const owner: OwningTest = {
      task: test.task,
      onTestFinished: (end) => {
        test.onTestFinished(async () => {
          const report = await Promise.allSettled([end()]);
          expect(report.map(({ status }) => status)).toEqual(['rejected']);
          const [failed] = report;
          expect(
            failed?.status === 'rejected' &&
              failed.reason instanceof AggregateError &&
              failed.reason.errors[0] === first,
          ).toBe(true);
        });
      },
    };
    void owned(
      owner,
      async (testFinished) => {
        await aborted(testFinished);
        throw first;
      },
      () => undefined,
    );
    expect(first.cause).toBe(last);
  });
});

describe('a check that fails while a listener is closing', () => {
  it('fails', async (test) => {
    await openOneOfEach(test);
    let state = 'open';
    test.onTestFinished(() => {
      expect(state).toBe('closed');
    });
    const closable = await openClosable(test, async () => ({
      close: async () => {
        state = 'closing';
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
        state = 'closed';
      },
    }));
    void closable.close();
    expect.fail('the check failed');
  });
  leavesNothingOpen();
});

describe('a check that fails before a cleanup that fails too', () => {
  it('fails', async (test) => {
    await openOneOfEach(test);
    await owned(
      test,
      () => Promise.resolve(),
      () => Promise.reject(new Error('the cleanup failed')),
    );
    expect.fail('the check failed');
  });
  leavesNothingOpen();
});

describe('a test that opens another listener while it is cleaned up after its timeout', () => {
  it('fails', { timeout: 1000 }, async (test) => {
    const { options } = await openOneOfEach(test);
    openFakeClock(test, { toFake: ['setTimeout', 'clearTimeout'] });
    const testEnds = signalled();
    test.onTestFinished(testEnds.signal);
    await testEnds.happened;
    const late = await openListenerAt(test, options);
    expect(late.socketPath).toBe('');
  });
  leavesNothingOpen();
});

const nextSocketPath = join(tmpdir(), 'next.sock');

const methods = [
  'listener.transport',
  'listener.connect',
  'listener.fetch',
  'listener.close',
  'clock.advance',
  'clock.set',
  'clock.restore',
  'running.close',
  'transport.request',
] as const;

type Starter = keyof typeof ownedResources | keyof typeof ownedLocalIpc | (typeof methods)[number];

const everythingToStart = async (test: OwningTest, trustIsRead: Promise<void>) => {
  const { directory, options, silentPath } = await openOneOfEach(test);
  const listener = await openListener(test, listenerTestOptions());
  const running = await openListenerAt(test, options);
  const clock = openFakeClock(test, { toFake: ['Date'] });
  const noop = (): void => undefined;
  const runs = (): void => {
    opened.lateRuns += 1;
  };
  const waits = (stopped: AbortSignal) => once(new EventEmitter(), 'never', { signal: stopped });
  const liveness = { kind: 'liveness', protocolMajor: 1 } as const;
  const transport = openTransport(test, {
    ...listener.pinned,
    socketPath: nextSocketPath,
    trustRecordReader: {
      read: () =>
        Effect.flatMap(
          Effect.promise(() => trustIsRead),
          () => listener.pinned.trustRecordReader.read(),
        ),
    },
  });
  const starters: Readonly<Record<Starter, () => unknown>> = {
    owned: () => owned(test, waits, noop),
    ownedNow: () => ownedNow(test, noop, noop),
    temporaryDirectory: () => temporaryDirectory(test, 'stendar-owned-late-'),
    openServer: () => openServer(test, join(directory, 'late.sock')),
    openTlsServer: () => openTlsServer(test, join(directory, 'late-tls.sock'), {}, noop),
    openConnection: () => openConnection(test, silentPath),
    openSocket: () => openSocket(test, () => connectToLocalIpc(silentPath)),
    openFakeClock: () => openFakeClock(test, { toFake: ['Date'] }),
    openTimer: () => openTimer(test, runs, 10),
    openInterval: () => openInterval(test, runs, 10),
    elapsed: () => elapsed(test, 60_000),
    within: () => within(test, 60_000, () => never),
    withinTurns: () => withinTurns(test, Infinity, () => never),
    openClosable: () => openClosable(test, (stopped) => waits(stopped).then(() => listener)),
    openClient: () => openClient(test, silentPath),
    fetchOverLocalIpc: () => fetchOverLocalIpc(test, silentPath, '/'),
    openTransport: () => transport.request(liveness),
    'transport.request': () => transport.request(liveness),
    openListener: () => openListener(test, listenerTestOptions()),
    openListenerAt: () =>
      openListenerAt(test, { ...options, socketPath: join(directory, 'ipc', 'late.sock') }),
    replaceListener: () => replaceListener(test, running, options),
    'running.close': () => running.close(),
    openClosingWatch: () => openClosingWatch(test),
    watchConnections: () => watchConnections(test, () => never),
    'listener.transport': () => listener.transport().request(liveness),
    'listener.connect': () => listener.connect(),
    'listener.fetch': () => listener.fetch('/'),
    'listener.close': () => listener.close(),
    'clock.advance': () => {
      clock.advance(1);
    },
    'clock.set': () => {
      clock.set(0);
    },
    'clock.restore': () => {
      clock.restore();
    },
  };
  return { starters, results: { listener, clock, running, transport } };
};

const startedDuring = async (test: OwningTest, goOn: () => Promise<void> | void) => {
  const listener = await openListener(test, listenerTestOptions());
  const server = await openServer(test, nextSocketPath);
  let connections = 0;
  server.on('connection', () => {
    connections += 1;
  });
  openFakeClock(test, { toFake: ['Date'], now: 0 });
  const directories = await temporaryDirectories();
  const handles = process.getActiveResourcesInfo();
  await goOn();
  await elapsed(test, 20);
  const newHandles = process.getActiveResourcesInfo();
  for (const handle of handles)
    if (newHandles.includes(handle)) newHandles.splice(newHandles.indexOf(handle), 1);
  const { status } = await listener.fetch('/stendar/v1/live', {
    headers: { 'stendar-protocol-major': '1' },
  });
  return {
    connections,
    newHandles,
    newDirectories: (await temporaryDirectories()).filter((name) => !directories.includes(name)),
    clock: { faked: vi.isFakeTimers(), now: Date.now() },
    listenerAnswers: status,
    lateRuns: opened.lateRuns,
    subscribed: hasSubscribers('http.server.request.start'),
  };
};

const nothing = {
  connections: 0,
  newHandles: [],
  newDirectories: [],
  clock: { faked: true, now: 0 },
  listenerAnswers: 200,
  lateRuns: 0,
  subscribed: false,
};

describe.each([...Object.keys(ownedResources), ...Object.keys(ownedLocalIpc), ...methods])(
  '%s under way when its test fails',
  (name) => {
    const trust = signalled();
    it('fails', async (test) => {
      const { starters } = await everythingToStart(test, trust.happened);
      void starters[name as Starter]();
      expect.fail('the check failed');
    });
    it('starts nothing in the next test', async (test) => {
      await expect(startedDuring(test, trust.signal)).resolves.toEqual(nothing);
    });
    leavesNothingOpen();
  },
);

describe('a test that goes on after its timeout, while the next test runs', () => {
  const nextTestRuns = signalled();
  const lateSteps = Promise.withResolvers<readonly (readonly [string, string])[]>();
  it('fails', { timeout: 2000 }, async (test) => {
    const { starters, results } = await everythingToStart(test, nextTestRuns.happened);
    expect(
      Object.entries<object>(results)
        .flatMap(([owner, resource]) =>
          Object.entries(resource).flatMap(([name, member]) =>
            typeof member === 'function' ? [`${owner}.${name}`] : [],
          ),
        )
        .toSorted(),
    ).toEqual(methods.toSorted());
    await expect(nextTestRuns.happened).resolves.toBeUndefined();
    const outcomes: [string, string][] = [];
    for (const [name, start] of Object.entries(starters)) {
      try {
        await start();
        outcomes.push([name, 'started']);
      } catch (cause) {
        outcomes.push([name, String(cause)]);
      }
    }
    lateSteps.resolve(outcomes);
  });
  it('starts nothing in the next test', async (test) => {
    let outcomes: readonly (readonly [string, string])[] = [];
    await expect(
      startedDuring(test, async () => {
        nextTestRuns.signal();
        outcomes = await lateSteps.promise;
      }),
    ).resolves.toEqual(nothing);
    const refusal =
      'Error: Do this in the body of a running test that has not failed, so that the test can clean it up.';
    expect(outcomes.filter(([, outcome]) => outcome !== refusal)).toEqual([]);
  });
  leavesNothingOpen();
});

describe('a refusal check whose listener starts', () => {
  it('fails', async (test) => {
    await openOneOfEach(test);
    const starting = openListener(test, listenerTestOptions());
    await starting;
    await expect(starting).rejects.toThrow('refused');
  });
  leavesNothingOpen();
});

describe('a check that fails while a busy listener closes on a stopped clock', () => {
  it('fails', { timeout: 5000 }, async (test) => {
    const called = signalled();
    const listener = await openListener(
      test,
      listenerTestOptions({
        shutdownBoundMs: 60_000,
        ceremony: async () => {
          called.signal();
          return never;
        },
      }),
    );
    void listener.fetch('/stendar/v1/ceremonies', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stendar-protocol-major': '1' },
      body: JSON.stringify({ method: 'identity.authentication.begin', payload: {} }),
    });
    await called.happened;
    openFakeClock(test, { toFake: ['setTimeout', 'clearTimeout'] });
    void listener.close();
    expect.fail('the check failed');
  });
  leavesNothingOpen();
});

describe('a listener whose close fails only during the cleanup', () => {
  it('fails', async (test) => {
    let closes = 0;
    const closable = await openClosable(test, async () => ({
      close: async () => {
        closes += 1;
        if (closes === 1) throw new Error('the close failed');
      },
    }));
    expect(closable).toHaveProperty('close');
  });
});

describe('a listener whose close fails with a group of errors', () => {
  it.for([0, 1])('fails when the group has %i errors', async (length, test) => {
    const group = Array.from({ length }, () => new Error('one of the group'));
    let closes = 0;
    const closable = await openClosable(test, async () => ({
      close: async () => {
        closes += 1;
        if (closes === 1) throw new AggregateError(group, 'the close failed');
      },
    }));
    expect(closable).toHaveProperty('close');
  });
});

describe('a listener that has closed although its close fails', () => {
  it('fails', async (test) => {
    const { options } = await openOneOfEach(test);
    const closable = await openClosable(test, async () => {
      const listener = await createTlsLocalIpcClientProtocolListener(options);
      return {
        close: async () => {
          await listener.close();
          throw new Error('the close failed');
        },
      };
    });
    expect(closable).toHaveProperty('close');
  });
  leavesNothingOpen();
});

describe('a close that fails before another one that never ends', () => {
  const openHanging = async (test: TestContext, closes: readonly (() => Promise<void>)[]) => {
    const left = [...closes];
    const owner: OwningTest = {
      task: test.task,
      onTestFinished: (end) => {
        test.onTestFinished(end, 500);
      },
    };
    return openClosable(owner, async () => ({ close: async () => left.shift()?.() }));
  };
  const closeFails = async (): Promise<void> => {
    throw new Error('the close failed');
  };
  it('fails when the second close is the one of the cleanup', async (test) => {
    const closable = await openHanging(test, [closeFails, () => never]);
    expect(closable).toHaveProperty('close');
  });
  it('fails when both closes were under way', async (test) => {
    const closable = await openHanging(test, [closeFails, () => never]);
    void closable.close();
    void closable.close();
    expect.fail('the check failed');
  });
});

describe('a test that passes', () => {
  let passed: OwningTest | undefined;
  it('fails', async (test) => {
    passed = test;
    const testEnds = signalled();
    void owned(
      test,
      async () => {
        await testEnds.happened;
        throw new Error('the work failed late');
      },
      () => undefined,
    );
    test.onTestFinished(testEnds.signal);
    expect(test.task.name).toBe('fails');
  });
  it('can start nothing afterwards', () => {
    expect(() => openTimer(passed!, () => undefined, 1)).toThrow('a running test');
  });
});

describe('a limit that passes before its work fails', () => {
  it('fails', async (test) => {
    const limitPassed = signalled();
    const work = async () => {
      await limitPassed.happened;
      throw new Error('the work failed after its limit');
    };
    await expect(within(test, 1, work)).resolves.toBeUndefined();
    limitPassed.signal();
    await elapsed(test, 1);
  });
});

describe('a check that fails before a limited wait whose work then fails', () => {
  it('fails', async (test) => {
    const testEnds = signalled();
    void within(test, 60_000, async () => {
      await testEnds.happened;
      throw new Error('the work failed late');
    });
    test.onTestFinished(testEnds.signal);
    expect.fail('the check failed');
  });
});

describe('a test with retries', () => {
  it('fails', { retry: 1 }, (test) => {
    expect(openTimer(test, () => undefined, 1)).toBeUndefined();
  });
});

describe('a test with repeats', () => {
  it('fails', { repeats: 1 }, (test) => {
    expect(openTimer(test, () => undefined, 1)).toBeUndefined();
  });
});

describe('a test that is meant to fail', () => {
  it.fails('fails', (test) => {
    expect(openTimer(test, () => undefined, 1)).toBeUndefined();
  });
});

describe('sockets and servers of a test that has ended', () => {
  const left = { sockets: [] as Socket[], servers: [] as Server[], refusals: [] as unknown[] };
  it('are opened', async (test) => {
    const directory = await temporaryDirectory(test, 'stendar-owned-again-');
    const path = join(directory, 'first.sock');
    left.servers.push(
      await openServer(test, path),
      await openTlsServer(test, join(directory, 'tls.sock'), {}, () => undefined),
    );
    left.sockets.push(openConnection(test, path), openClient(test, path));
    for (const server of left.servers)
      server.once('close', () => {
        try {
          server.listen(nextSocketPath);
        } catch (cause) {
          left.refusals.push(cause);
        }
      });
    expect(left.sockets.filter(({ destroyed }) => destroyed)).toEqual([]);
  });
  it('do not start again', () => {
    expect(left.refusals).toHaveLength(left.servers.length);
    for (const socket of left.sockets)
      expect(() => socket.on('error', () => undefined).connect(nextSocketPath)).toThrow('again');
    for (const server of left.servers)
      expect(() => server.on('error', () => undefined).listen(nextSocketPath)).toThrow('again');
  });
  leavesNothingOpen();
});

describe('a wait with a limit', () => {
  let timersBefore = 0;
  it('stops its timer when the work ends first', async (test) => {
    openFakeClock(test, { toFake: ['setTimeout', 'clearTimeout'] });
    await expect(within(test, 60_000, () => Promise.resolve('done'))).resolves.toBe('done');
    await expect(within(test, 60_000, () => Promise.reject(new Error('no')))).rejects.toThrow('no');
    expect(vi.getTimerCount()).toBe(0);
  });
  it('stops taking turns when the work ends first', async (test) => {
    await expect(withinTurns(test, Infinity, () => Promise.resolve('done'))).resolves.toBe('done');
    await expect.poll(() => openHandles('Immediate')).toBe(0);
  });
  it('fails', { timeout: 100 }, async (test) => {
    timersBefore = openHandles('Timeout');
    await expect(within(test, 60_000, () => never)).resolves.toBeUndefined();
  });
  it('leaves no timer when its test times out', () => {
    expect(openHandles('Timeout')).toBeLessThanOrEqual(timersBefore);
  });
});
