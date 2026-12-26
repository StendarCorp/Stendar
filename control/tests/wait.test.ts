import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { delay, lookUntil } from '../src/resources/wait.js';

describe('the shared wait', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function waiting(
    { within, signal }: { within: number; signal?: AbortSignal },
    look: (at: number) => string,
  ) {
    const start = performance.now();
    const looks: number[] = [];
    const wait = lookUntil(
      () => {
        const at = performance.now() - start;
        looks.push(at);
        return look(at);
      },
      (seen) => seen === 'ready',
      { within, pause: 10_000, signal },
    );
    await vi.runAllTimersAsync();
    return { seen: await wait, ended: performance.now() - start, looks };
  }

  it('finds what arrives during the last partial pause', async () => {
    expect(await waiting({ within: 25_000 }, (at) => (at > 20_001 ? 'ready' : 'starting'))).toEqual(
      { seen: 'ready', ended: 25_000, looks: [0, 10_000, 20_000, 25_000] },
    );
  });

  it.each([
    [25_000, [0, 10_000, 20_000, 25_000]],
    [20_000, [0, 10_000, 20_000]],
    [3_000, [0, 3_000]],
    [0, [0]],
  ])('gives up only once all %i ms have passed', async (within, looks) => {
    expect(await waiting({ within }, (at) => `starting at ${at}`)).toEqual({
      seen: `starting at ${within}`,
      ended: within,
      looks,
    });
  });

  it('looks once more when a slow look outlasts the time', async () => {
    const slow = (at: number) => {
      if (at > 0) return 'ready';
      vi.advanceTimersByTime(4_000);
      return 'starting';
    };
    expect(await waiting({ within: 3_000 }, slow)).toEqual({
      seen: 'ready',
      ended: 4_000,
      looks: [0, 4_000],
    });
  });

  it('stops at an abort without another look', async () => {
    const stopping = new AbortController();
    const aborting = (at: number) => {
      if (at > 0) stopping.abort();
      return 'starting';
    };
    expect(await waiting({ within: 25_000, signal: stopping.signal }, aborting)).toEqual({
      seen: 'starting',
      ended: 10_000,
      looks: [0, 10_000],
    });
  });

  it('stops after a set number of tries, also before its time is over', async () => {
    const start = performance.now();
    const looks: number[] = [];
    const wait = lookUntil(
      () => looks.push(performance.now() - start),
      () => false,
      { within: 60_000, tries: 3, pause: 10_000 },
    );
    await vi.runAllTimersAsync();
    expect(await wait).toBe(3);
    expect(looks).toEqual([0, 10_000, 20_000]);
  });

  it('pauses on when a timer fires before the pause is over', async () => {
    vi.spyOn(performance, 'now')
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(99)
      .mockReturnValueOnce(100);
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const rested = vi.fn();
    void delay(100).then(rested);
    await vi.advanceTimersByTimeAsync(100);
    expect(rested).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(rested).toHaveBeenCalledOnce();
  });
});
