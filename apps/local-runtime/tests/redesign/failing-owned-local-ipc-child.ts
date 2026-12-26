import { addAbortListener, EventEmitter, once } from 'node:events';
import { lstat } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  createTlsLocalIpcClientProtocolListener,
  type TlsLocalIpcClientProtocolListenerOptions,
} from '../../src/adapters/client-protocol-listener.js';
import {
  openConnection,
  openFakeClock,
  openServer,
  openTlsServer,
  owned,
  temporaryDirectory,
  type OwningTest,
} from '../../../../tests/owned-resources.js';
import { listenerTestOptions } from '../fixtures/redesign/client-protocol-listener.js';
import {
  elapsed,
  fetchOverLocalIpc,
  openClient,
  openClosable,
  openInterval,
  openListener,
  openListenerAt,
  replaceListener,
  within,
  withinTurns,
} from '../fixtures/redesign/owned-local-ipc.js';
import { createTlsListenerIdentity } from '../fixtures/redesign/tls-local-ipc-listener.js';

const openHandles = (kind: string): number =>
  process.getActiveResourcesInfo().filter((resource) => resource === kind).length;

const pipesOfTheTestRunner = openHandles('PipeWrap');

const opened = {
  directory: '',
  listenerDirectory: '',
  starts: 0,
  ticks: 0,
  clientsLeftOpen: 0,
  runningCloses: 0,
};

const never = new Promise<never>(() => undefined);

const signalled = () => {
  let signal = (): void => undefined;
  const happened = new Promise<void>((resolve) => {
    signal = resolve;
  });
  return { happened, signal: () => signal() };
};

const openOneOfEach = async (test: OwningTest) => {
  opened.directory = await temporaryDirectory(test, 'stendar-owned-failure-');
  const silentPath = join(opened.directory, 'silent.sock');
  const silent = await openServer(test, silentPath);
  const { secureContext } = await createTlsListenerIdentity();
  const options = {
    ...listenerTestOptions({ requestTimeoutMs: 60_000, handlerDeadlineMs: 120_000 }),
    socketPath: join(opened.directory, 'ipc', 'runtime.sock'),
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
    socketPath: join(opened.directory, 'ipc', 'first.sock'),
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
  return { options, silent, silentPath };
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
        throw new Error('the shutdown failed');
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

const untilTheTestEnds = (test: OwningTest): Promise<void> => owned(test, aborted, () => undefined);

const leavesNothingOpen = (): void => {
  it('leaves nothing open', async (test) => {
    const { starts, ticks } = opened;
    await within(test, 20, never);
    expect(opened.clientsLeftOpen).toBe(0);
    expect(vi.isFakeTimers()).toBe(false);
    for (const directory of [opened.directory, opened.listenerDirectory])
      await expect(lstat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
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
    const running = await runningListenerWhoseCloseFails(test, options, () => testEnds);
    const testEnds = untilTheTestEnds(test);
    let attempts = 0;
    const replacement = await replaceListener(test, running, {
      ...options,
      get maximumWaitMs() {
        attempts += 1;
        if (attempts < 3) return options.maximumWaitMs;
        throw new Error('the replacement failed');
      },
    });
    expect(replacement.socketPath).toBe(options.socketPath);
  });
  leavesNothingOpen();
  it('closes the listener again', () => {
    expect(opened.runningCloses).toBe(2);
  });
});

describe('a restart that still runs when its test times out', () => {
  it('fails', { timeout: 300 }, async (test) => {
    const { options } = await openOneOfEach(test);
    const running = await runningListenerWhoseCloseFails(test, options, () => testEnds);
    const testEnds = untilTheTestEnds(test);
    const replacement = await replaceListener(test, running, options);
    expect(replacement.socketPath).toBe(options.socketPath);
  });
  leavesNothingOpen();
  it('closes the listener again', () => {
    expect(opened.runningCloses).toBe(2);
  });
});

describe('a check that fails before two closes that then fail', () => {
  it('fails', async (test) => {
    await openOneOfEach(test);
    let closes = 0;
    const closable = await openClosable(test, async () => ({
      close: async () => {
        closes += 1;
        const attempt = closes;
        await testEnds;
        throw new Error(`close ${String(attempt)} failed`);
      },
    }));
    const testEnds = untilTheTestEnds(test);
    void closable.close();
    void closable.close();
    expect.fail('the check failed');
  });
  leavesNothingOpen();
});

describe('a check that fails before two openings that then fail alike', () => {
  it('fails', async (test) => {
    await openOneOfEach(test);
    const failsLate = async (testFinished: AbortSignal) => {
      await aborted(testFinished);
      throw new Error('the opening failed');
    };
    void owned(test, failsLate, () => undefined);
    void owned(test, failsLate, () => undefined);
    void owned(
      test,
      (signal) => once(new EventEmitter(), 'never', { signal }),
      () => undefined,
    );
    expect.fail('the check failed');
  });
  leavesNothingOpen();
});

describe('a check that fails while a listener is closing', () => {
  it('fails', async (test) => {
    const { options } = await openOneOfEach(test);
    let state = 'closing';
    test.onTestFinished(() => {
      expect(state).toBe('closed');
    });
    const listener = await openListenerAt(test, options);
    void listener.close().then(() => {
      state = 'closed';
    });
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
    await untilTheTestEnds(test);
    const late = await openListenerAt(test, options);
    expect(late.socketPath).toBe('');
  });
  leavesNothingOpen();
});

describe('a test that goes on after its timeout, while the next test runs', () => {
  const nextTestRuns = signalled();
  const lateSteps = Promise.withResolvers<Readonly<Record<string, string>>>();
  const refusal =
    'Do this in the body of a running test that has not failed, so that the test can clean it up.';
  it('fails', { timeout: 2000 }, async (test) => {
    const { options, silentPath } = await openOneOfEach(test);
    const listener = await openListener(test, listenerTestOptions());
    const transport = listener.transport();
    const clock = openFakeClock(test, { toFake: ['Date'] });
    clock.restore();
    await expect(nextTestRuns.happened).resolves.toBeUndefined();
    const steps: Readonly<Record<string, () => unknown>> = {
      directory: () => temporaryDirectory(test, 'stendar-owned-late-'),
      listener: () => openListener(test, listenerTestOptions()),
      'listener at a path': () => openListenerAt(test, options),
      replacement: () => replaceListener(test, listener, options),
      'close of the listener': () => listener.close(),
      server: () => openServer(test, silentPath),
      'TLS server': () => openTlsServer(test, silentPath, {}, () => undefined),
      connection: () => openConnection(test, silentPath),
      client: () => openClient(test, silentPath),
      "client of the test's listener": () => listener.connect(),
      "request to the test's listener": () => listener.fetch('/'),
      "transport of the test's listener": () =>
        transport.request({ kind: 'liveness', protocolMajor: 1 }),
      wait: () => elapsed(test, 1),
      limit: () => within(test, 60_000, never),
      interval: () => openInterval(test, () => undefined, 1),
      clock: () => openFakeClock(test, { toFake: ['Date'] }),
      'clock moved on': () => {
        clock.advance(1);
      },
      'clock set': () => {
        clock.set(0);
      },
      'clock restored': () => {
        clock.restore();
      },
    };
    const outcomes: Record<string, string> = {};
    for (const [step, take] of Object.entries(steps)) {
      try {
        await take();
        outcomes[step] = 'done';
      } catch (cause) {
        const refused = cause instanceof Error && cause.message === refusal;
        outcomes[step] = refused ? 'refused' : String(cause);
      }
    }
    lateSteps.resolve(outcomes);
  });
  it('changes nothing in the next test', async (test) => {
    const listener = await openListener(test, listenerTestOptions());
    openFakeClock(test, { toFake: ['Date'], now: 0 });
    const pipes = openHandles('PipeWrap');
    nextTestRuns.signal();
    const outcomes = await lateSteps.promise;
    expect(Object.entries(outcomes).filter(([, outcome]) => outcome !== 'refused')).toEqual([]);
    expect(Object.keys(outcomes)).toHaveLength(19);
    expect(openHandles('PipeWrap')).toBe(pipes);
    expect({ faked: vi.isFakeTimers(), now: Date.now() }).toEqual({ faked: true, now: 0 });
    const { status } = await listener.fetch('/stendar/v1/live', {
      headers: { 'stendar-protocol-major': '1' },
    });
    expect(status).toBe(200);
  });
  leavesNothingOpen();
});

describe('a refusal check whose listener starts', () => {
  it('fails', async (test) => {
    await openOneOfEach(test);
    const starting = openListener(test, listenerTestOptions());
    opened.listenerDirectory = dirname(dirname((await starting).socketPath));
    await expect(starting).rejects.toThrow('refused');
  });
  leavesNothingOpen();
});

describe('a check that fails while a listener is starting and a request is unanswered', () => {
  it('fails', async (test) => {
    const { options, silent, silentPath } = await openOneOfEach(test);
    void fetchOverLocalIpc(test, silentPath, '/');
    await once(silent, 'connection');
    void openListenerAt(test, options);
    expect.fail('the check failed');
  });
  leavesNothingOpen();
});

describe('a wait with a limit', () => {
  let timersBefore = 0;
  it('stops its timer when the work ends first', async (test) => {
    openFakeClock(test, { toFake: ['setTimeout', 'clearTimeout'] });
    await expect(within(test, 60_000, Promise.resolve('done'))).resolves.toBe('done');
    await expect(within(test, 60_000, Promise.reject(new Error('no')))).rejects.toThrow('no');
    expect(vi.getTimerCount()).toBe(0);
  });
  it('stops taking turns when the work ends first', async () => {
    await expect(withinTurns(Infinity, Promise.resolve('done'))).resolves.toBe('done');
    await expect.poll(() => openHandles('Immediate')).toBe(0);
  });
  it('fails', { timeout: 100 }, async (test) => {
    timersBefore = openHandles('Timeout');
    await expect(within(test, 60_000, never)).resolves.toBeUndefined();
  });
  it('leaves no timer when its test times out', () => {
    expect(openHandles('Timeout')).toBeLessThanOrEqual(timersBefore);
  });
});
