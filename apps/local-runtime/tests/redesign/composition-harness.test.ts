import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { OccupancyHeld } from '@stendar/control/lifecycle';
import { DaemonPathsInvalid } from '../../src/composition/daemon.js';
import {
  authenticateHuman,
  cleanupCompositionHarness,
  invokeOperation,
  pinnedClient,
  startInProcessDaemon,
  temporaryLayout,
} from './composition-harness.js';
import { matching } from '../../../../tests/matchers.js';

const uninitializedCeremony = {
  kind: 'ceremony-result',
  method: 'identity.enrollment.begin',
  payload: { kind: 'uninitialized' },
};

const rejectionOf = (pending: Promise<unknown>): Promise<unknown> =>
  pending.then(
    () => {
      throw new Error('expected the in-process daemon start to reject');
    },
    (cause: unknown) => cause,
  );

afterEach(() => cleanupCompositionHarness());

describe('in-process composition harness', () => {
  it('serves the anonymous enrollment ceremony and an authenticated lifecycle.status over the real listener', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout(), admission: 'deferred' });
    await expect(
      pinnedClient(daemon).ceremony({ method: 'identity.enrollment.begin', payload: {} }),
    ).resolves.toEqual(uninitializedCeremony);
    const { privateKey, session } = await authenticateHuman(daemon);
    const status = await invokeOperation(
      daemon,
      privateKey,
      session,
      'lifecycle.status',
      {},
      'in-process-status',
    );
    expect(status).toMatchObject({
      kind: 'normalized-result',
      output: { enrollment: 'initialized' },
    });
  }, 180_000);

  it('releases the installation on stop so a second daemon starts on the same layout, and a repeated stop resolves', async () => {
    const layout = temporaryLayout();
    const first = await startInProcessDaemon({ layout, admission: 'deferred' });
    await first.stop();
    const second = await startInProcessDaemon({ layout, admission: 'deferred' });
    await expect(
      pinnedClient(second).ceremony({ method: 'identity.enrollment.begin', payload: {} }),
    ).resolves.toEqual(uninitializedCeremony);
    await expect(first.stop()).resolves.toBeUndefined();
  }, 180_000);

  it('rejects a second daemon on a held layout with OccupancyHeld while the first keeps serving', async () => {
    const layout = temporaryLayout();
    const first = await startInProcessDaemon({ layout, admission: 'deferred' });
    const failure = await rejectionOf(startInProcessDaemon({ layout }));
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({
      message: matching.stringMatching(/^daemon ended before ready\n/u),
      cause: matching.any(OccupancyHeld),
    });
    await expect(
      pinnedClient(first).ceremony({ method: 'identity.enrollment.begin', payload: {} }),
    ).resolves.toEqual(uninitializedCeremony);
  }, 180_000);

  it('rejects within ten seconds with a DaemonPathsInvalid cause when the state directory override is relative', async () => {
    const layout = temporaryLayout();
    const started = performance.now();
    const failure = await rejectionOf(
      startInProcessDaemon({
        layout: { ...layout, env: { ...layout.env, STENDAR_LOCAL_RUNTIME_STATE_DIR: 'relative' } },
      }),
    );
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({
      message: matching.stringMatching(/^daemon ended before ready\n/u),
      cause: matching.any(DaemonPathsInvalid),
    });
  }, 180_000);

  it('stops a running in-process daemon and removes its layout during cleanup', async () => {
    const layout = temporaryLayout();
    const daemon = await startInProcessDaemon({ layout });
    await cleanupCompositionHarness();
    await expect(
      pinnedClient(daemon).ceremony({ method: 'identity.enrollment.begin', payload: {} }),
    ).rejects.toThrow();
    expect(existsSync(layout.root)).toBe(false);
  }, 180_000);
});
