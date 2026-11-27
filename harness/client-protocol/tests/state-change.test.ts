import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  ClientProtocolError,
  ClientProtocolTransportUncertain,
  matchStateChange,
  readSettlement,
  settleStateChange,
  type StateChange,
  type StateChangeBranches,
} from '../src/index.js';

const refusal = new ClientProtocolError({
  status: 429,
  code: 'RATE_LIMITED',
  message: 'The change was refused.',
  origin: 'daemon',
});

const lost = new ClientProtocolTransportUncertain({ reason: 'reset', cause: new Error('reset') });

const lostAnswer = (cause: unknown): { readonly lost: unknown } | undefined =>
  cause instanceof ClientProtocolTransportUncertain ? { lost: cause } : undefined;

const describeChange = (change: StateChange<number, { readonly lost: unknown }>): string =>
  matchStateChange(change, {
    succeeded: (value) => `succeeded ${value}`,
    refused: (error) => `refused ${error.code}`,
    outcomeUnknown: (_unknown, requestId) => `unknown ${requestId ?? 'without a request'}`,
  });

describe('state changes', () => {
  it('reads an answered change as succeeded', async () => {
    const change = await settleStateChange(async () => 7, {
      unknownOf: lostAnswer,
      requestId: () => 'request-1',
    });
    expect(describeChange(change)).toBe('succeeded 7');
  });

  it('reads a protocol refusal as refused', async () => {
    const change = await settleStateChange(
      async (): Promise<number> => {
        throw refusal;
      },
      { unknownOf: lostAnswer, requestId: () => 'request-1' },
    );
    expect(describeChange(change)).toBe('refused RATE_LIMITED');
  });

  it('reads a lost answer as outcome unknown with the request that was sent', async () => {
    const change = await settleStateChange(
      async (): Promise<number> => {
        throw lost;
      },
      { unknownOf: lostAnswer, requestId: () => 'request-1' },
    );
    expect(change).toEqual({ kind: 'outcome-unknown', unknown: { lost }, requestId: 'request-1' });
    expect(describeChange(change)).toBe('unknown request-1');
  });

  it('lets the caller claim a refusal-shaped error as a lost answer first', async () => {
    const change = await settleStateChange(
      async (): Promise<number> => {
        throw refusal;
      },
      { unknownOf: (cause) => ({ lost: cause }), requestId: () => undefined },
    );
    expect(describeChange(change)).toBe('unknown without a request');
  });

  it('rethrows a failure that is neither a refusal nor a claimed lost answer', async () => {
    await expect(
      settleStateChange(async (): Promise<number> => {
        throw lost;
      }, readSettlement),
    ).rejects.toBe(lost);
  });

  it('cannot be read without every branch', () => {
    expectTypeOf<{
      readonly succeeded: (value: number) => string;
      readonly refused: (refusal: ClientProtocolError) => string;
    }>().not.toExtend<StateChangeBranches<number, unknown, string>>();
    expectTypeOf<{
      readonly succeeded: (value: number) => string;
      readonly outcomeUnknown: (unknown: unknown) => string;
    }>().not.toExtend<StateChangeBranches<number, unknown, string>>();
  });

  it('makes a read settlement unable to report an unknown outcome', async () => {
    const change = await settleStateChange(async () => 1, readSettlement);
    expectTypeOf(change).toEqualTypeOf<StateChange<number, never>>();
  });
});
