import { describe, expect, it, vi } from 'vitest';
import { matching } from '../../tests/matchers.js';
import type { LifecyclePersistenceAccess } from '../src/lifecycle/assembly.js';
import { observeTrustedTime } from '../src/lifecycle/index.js';
import { writeTrustedClockCheckpoint } from '../src/lifecycle/trusted-clock-checkpoint.js';
import {
  isObservedTrustedClockCheckpoint,
  monotonicEpoch,
  type TransactionContext,
} from '../src/resources/index.js';

describe('trusted clock checkpoint persistence', () => {
  const context = {} as TransactionContext;
  const { checkpoint } = observeTrustedTime({
    previous: null,
    wallClockMilliseconds: 3_000,
    monotonicMilliseconds: 12,
    monotonicEpoch: monotonicEpoch('copy-epoch'),
  });

  it('executes one write for an observed checkpoint', () => {
    const access = { execute: vi.fn<LifecyclePersistenceAccess['execute']>() };
    expect(isObservedTrustedClockCheckpoint(checkpoint)).toBe(true);
    writeTrustedClockCheckpoint(context, { access, checkpoint, previous: null });
    expect(access.execute).toHaveBeenCalledOnce();
  });

  it('rejects a spread copy of an observed checkpoint before executing a write', () => {
    const access = { execute: vi.fn<LifecyclePersistenceAccess['execute']>() };
    const copy = { ...checkpoint };

    expect(isObservedTrustedClockCheckpoint(copy)).toBe(false);
    expect(() =>
      writeTrustedClockCheckpoint(context, { access, checkpoint: copy, previous: null }),
    ).toThrow(
      matching.objectContaining({
        constructor: TypeError,
        message: 'trusted clock checkpoint was not observed',
      }),
    );
    expect(access.execute).not.toHaveBeenCalled();
  });
});
