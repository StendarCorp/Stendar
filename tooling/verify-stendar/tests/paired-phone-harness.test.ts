import { describe, expect, it } from 'vitest';

import { timed } from '../src/paired-phone-harness.js';

const pendingTimers = (): number =>
  process.getActiveResourcesInfo().filter((resource) => resource === 'Timeout').length;

describe('verify-stendar paired phone harness bounded wait', () => {
  it('leaves no timer pending once the work it raced answers first', async () => {
    const before = pendingTimers();

    const result = await timed(Promise.resolve('answered'), 600_000, new AbortController().signal);

    expect(result).toEqual({ kind: 'value', value: 'answered' });
    expect(pendingTimers()).toBe(before);
  });

  it('stops listening on the run signal once the work it raced answers first', async () => {
    const run = new AbortController();

    await timed(Promise.resolve('answered'), 600_000, run.signal);
    const pending = pendingTimers();
    run.abort();

    expect(pendingTimers()).toBe(pending);
  });

  it('answers timeout when the work outlasts the wait', async () => {
    const result = await timed(new Promise(() => undefined), 10, new AbortController().signal);

    expect(result).toEqual({ kind: 'timeout' });
  });

  it('answers timeout when the run is aborted before the wait ends', async () => {
    const run = new AbortController();
    const waiting = timed(new Promise(() => undefined), 600_000, run.signal);
    run.abort();

    await expect(waiting).resolves.toEqual({ kind: 'timeout' });
  });
});
