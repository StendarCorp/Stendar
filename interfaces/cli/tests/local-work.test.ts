import { TerminationReceived } from '@stendar/control/resources/termination';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { LocalWorkFailed, localWork } from '../src/integration/local-work.js';

const failureOf = (rejection: unknown) =>
  Effect.runPromise(Effect.flip(localWork('Reading the record', () => Promise.reject(rejection))));

describe('local work that fails', () => {
  it('names the step and the reason of a rejected error, keeping the cause', async () => {
    const cause = new Error('EIO: i/o error, read');

    const failure = await failureOf(cause);

    expect(failure).toBeInstanceOf(LocalWorkFailed);
    expect(failure.message).toBe('Reading the record failed: EIO: i/o error, read');
    expect(failure.cause).toBe(cause);
  });

  it('names the step for a rejected value with no prototype instead of throwing while it reports', async () => {
    const failure = await failureOf(Object.create(null));

    expect(failure.message).toBe('Reading the record failed: a value that is not an error');
  });

  it('passes a stop signal through unchanged so the command still reports that it stopped', async () => {
    const stopped = new TerminationReceived('SIGINT');

    const failure = await failureOf(stopped);

    expect(failure).toBe(stopped);
  });
});
