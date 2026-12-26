import { getEventListeners } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { lookAfter, lookUntil, within } from '../src/resources/wait.js';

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
    void lookAfter(100, rested);
    await vi.advanceTimersByTimeAsync(100);
    expect(rested).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(rested).toHaveBeenCalledOnce();
  });

  it('looks once the pause is over and returns what it saw', async () => {
    const start = performance.now();
    const looking = lookAfter(3_000, () => performance.now() - start);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await looking).toBe(3_000);
  });

  it.each([0, -5])('gives way to a timer and then looks when the pause is %i ms', async (pause) => {
    const looked = vi.fn(() => 'seen');
    const looking = lookAfter(pause, looked);
    await Promise.resolve();
    expect(looked).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(await looking).toBe('seen');
  });

  it('lets other events happen between looks without a pause', async () => {
    vi.useRealTimers();
    let arrived = false;
    setImmediate(() => {
      arrived = true;
    });
    const seen = await lookUntil(
      () => arrived,
      (has) => has,
      { within: 500, pause: 0 },
    );
    expect(seen).toBe(true);
  });

  it.each([0, 60_000])(
    'looks at once, without a timer, when the signal ended before a pause of %i ms',
    async (pause) => {
      expect(await lookAfter(pause, () => 'seen', AbortSignal.abort())).toBe('seen');
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it('looks as soon as an abort cuts the pause short', async () => {
    const stopping = new AbortController();
    const start = performance.now();
    const looking = lookAfter(60_000, () => performance.now() - start, stopping.signal);
    await vi.advanceTimersByTimeAsync(20);
    stopping.abort();
    expect(await looking).toBe(20);
    expect(vi.getTimerCount()).toBe(0);
  });

  const never = () => new Promise<never>(() => undefined);
  const failingAfter = (milliseconds: number) =>
    lookAfter(milliseconds, () => {
      throw new Error('the work failed');
    });

  it('hands over the value of work that ends in time and drops its timer', async () => {
    const work = lookAfter(10, () => 'answered');
    const limited = within(work, 600_000);
    await vi.advanceTimersByTimeAsync(10);
    expect(await limited).toEqual({ kind: 'value', value: 'answered' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('fails as the work fails and drops its timer', async () => {
    const limited = within(failingAfter(10), 600_000).catch((cause: unknown) => cause);
    await vi.advanceTimersByTimeAsync(10);
    expect(await limited).toEqual(new Error('the work failed'));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports a timeout once the limit passes', async () => {
    const start = performance.now();
    const limited = within(never(), 5_000).then((ended) => [ended, performance.now() - start]);
    await vi.runAllTimersAsync();
    expect(await limited).toEqual([{ kind: 'timeout' }, 5_000]);
  });

  it('reports that it was stopped when the signal ends it before the limit', async () => {
    const stopping = new AbortController();
    const limited = within(never(), 600_000, stopping.signal);
    await vi.advanceTimersByTimeAsync(10);
    stopping.abort();
    expect(await limited).toEqual({ kind: 'stopped' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports that it was stopped when the signal has already ended', async () => {
    expect(await within(never(), 600_000, AbortSignal.abort())).toEqual({ kind: 'stopped' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps the outcome of work that has settled when the limit or the signal ends it', async () => {
    expect(await within(Promise.resolve('answered'), 0)).toEqual({
      kind: 'value',
      value: 'answered',
    });
    expect(await within(Promise.resolve('answered'), 5, AbortSignal.abort())).toEqual({
      kind: 'value',
      value: 'answered',
    });
    await expect(within(Promise.reject(new Error('the work failed')), 0)).rejects.toThrow(
      'the work failed',
    );
  });

  it('takes whichever comes first when the work fails and the limit passes in one moment', async () => {
    const failsFirst = within(failingAfter(5_000), 5_000).catch((cause: unknown) => cause);
    const { promise, reject } = Promise.withResolvers<never>();
    const limitFirst = within(promise, 5_000);
    void lookAfter(5_000, () => {
      reject(new Error('the work failed'));
    });
    await vi.runAllTimersAsync();
    expect(await failsFirst).toEqual(new Error('the work failed'));
    expect(await limitFirst).toEqual({ kind: 'timeout' });
  });

  it('leaves nothing listening on a signal that outlives the wait', async () => {
    const { signal } = new AbortController();
    const waits = Promise.all([
      lookAfter(10, () => 'seen', signal),
      lookUntil(
        () => 'starting',
        () => false,
        { tries: 3, pause: 10, signal },
      ),
      within(never(), 10, signal),
      within(Promise.resolve('answered'), 10, signal),
    ]);
    await vi.runAllTimersAsync();
    await waits;
    expect(getEventListeners(signal, 'abort')).toEqual([]);
  });

  it('leaves no unhandled rejection when the work fails after the limit', async () => {
    const unhandled = vi.fn<() => void>();
    process.on('unhandledRejection', unhandled);
    onTestFinished(() => {
      process.off('unhandledRejection', unhandled);
    });
    const limited = within(failingAfter(6_000), 5_000);
    await vi.runAllTimersAsync();
    expect(await limited).toEqual({ kind: 'timeout' });
    vi.useRealTimers();
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    expect(unhandled).not.toHaveBeenCalled();
  });
});
