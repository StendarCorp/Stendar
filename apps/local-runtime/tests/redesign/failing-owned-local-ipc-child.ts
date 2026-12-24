import { addAbortListener, once } from 'node:events';
import { lstat } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  openConnection,
  openFakeClock,
  openServer,
  owned,
  temporaryDirectory,
} from '../../../../tests/owned-resources.js';
import { listenerTestOptions } from '../fixtures/redesign/client-protocol-listener.js';
import {
  fetchOverLocalIpc,
  openClient,
  openClosable,
  openListener,
  openListenerAt,
  replaceListener,
} from '../fixtures/redesign/owned-local-ipc.js';
import { createTlsListenerIdentity } from '../fixtures/redesign/tls-local-ipc-listener.js';

const openPipes = (): number =>
  process.getActiveResourcesInfo().filter((resource) => resource === 'PipeWrap').length;

const pipesOfTheTestRunner = openPipes();

const opened = { directory: '', listenerDirectory: '', starts: 0, clientsLeftOpen: 0 };

const openOneOfEach = async () => {
  opened.directory = await temporaryDirectory('stendar-owned-failure-');
  const silentPath = join(opened.directory, 'silent.sock');
  const silent = await openServer(silentPath);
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
  const listener = await openListenerAt(options);
  const clients: Socket[] = [];
  opened.clientsLeftOpen = Number.NaN;
  onTestFinished(() => {
    opened.clientsLeftOpen = clients.filter((client) => !client.destroyed).length;
  });
  clients.push(openConnection(silentPath), openClient(listener.socketPath));
  await Promise.all([
    once(silent, 'connection'),
    ...clients.map((client) => once(client, 'connect')),
  ]);
  return { options, silent, silentPath };
};

const leavesNothingOpen = (): void => {
  it('leaves nothing open', async () => {
    const startsAtFinish = opened.starts;
    expect(opened.clientsLeftOpen).toBe(0);
    expect(vi.isFakeTimers()).toBe(false);
    for (const directory of [opened.directory, opened.listenerDirectory])
      await expect(lstat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect.poll(openPipes).toBe(pipesOfTheTestRunner);
    expect(opened.starts).toBe(startsAtFinish);
  });
};

describe('a listener whose shutdown fails while its replacement is still starting', () => {
  it('fails', async () => {
    const { options } = await openOneOfEach();
    const replacement = await replaceListener(
      {
        close: async () => {
          const startsBefore = opened.starts;
          await expect.poll(() => opened.starts).toBeGreaterThan(startsBefore + 1);
          throw new Error('the shutdown failed');
        },
      },
      options,
    );
    expect(replacement.socketPath).toBe(options.socketPath);
  });
  leavesNothingOpen();
});

describe('a replacement that is refused before the shutdown fails', () => {
  it('fails', async () => {
    const { options } = await openOneOfEach();
    let refused = (): void => undefined;
    const refusal = new Promise<void>((resolve) => {
      refused = resolve;
    });
    const running = await openClosable(async () => ({
      close: async () => {
        await refusal;
        throw new Error('the shutdown failed');
      },
    }));
    onTestFinished(() => {
      refused();
    });
    await expect(replaceListener(running, { ...options, maximumWaitMs: 0 })).resolves.toMatchObject(
      { socketPath: options.socketPath },
    );
  });
  leavesNothingOpen();
});

describe('a check that fails while a listener is closing', () => {
  it('fails', async () => {
    const { options } = await openOneOfEach();
    let state = 'closing';
    onTestFinished(() => {
      expect(state).toBe('closed');
    });
    const listener = await openListenerAt({
      ...options,
      socketPath: join(opened.directory, 'ipc', 'closing.sock'),
    });
    void listener.close().then(() => {
      state = 'closed';
    });
    expect.fail('the check failed');
  });
  leavesNothingOpen();
});

describe('a check that fails before a cleanup that fails too', () => {
  it('fails', async () => {
    await openOneOfEach();
    await owned(
      () => Promise.resolve(),
      () => Promise.reject(new Error('the cleanup failed')),
    );
    expect.fail('the check failed');
  });
  leavesNothingOpen();
});

describe('a test that opens another listener after its timeout', () => {
  it('fails', { timeout: 1000 }, async () => {
    const { options } = await openOneOfEach();
    openFakeClock({ toFake: ['setTimeout', 'clearTimeout'] });
    await owned(
      (testFinished) =>
        new Promise<void>((resolve) => {
          addAbortListener(testFinished, () => {
            resolve();
          });
        }),
      () => undefined,
    );
    const late = await openListenerAt({
      ...options,
      socketPath: join(opened.directory, 'late', 'runtime.sock'),
    });
    expect(late.socketPath).toBe('');
  });
  leavesNothingOpen();
});

describe('a refusal check whose listener starts', () => {
  it('fails', async () => {
    await openOneOfEach();
    const starting = openListener(listenerTestOptions());
    opened.listenerDirectory = dirname(dirname((await starting).socketPath));
    await expect(starting).rejects.toThrow('refused');
  });
  leavesNothingOpen();
});

describe('a check that fails while a listener is starting and a request is unanswered', () => {
  it('fails', async () => {
    const { options, silent, silentPath } = await openOneOfEach();
    void fetchOverLocalIpc(silentPath, '/');
    await once(silent, 'connection');
    void openListenerAt({
      ...options,
      socketPath: join(opened.directory, 'ipc', 'starting.sock'),
    });
    expect.fail('the check failed');
  });
  leavesNothingOpen();
});
