import { identityPrincipalsListContract } from '@stendar/control/identity/operations';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { actionProposeContract } from '@stendar/control/actions/operations';
import { clientOperation } from '../src/operation.js';
import type { StoppedBeforeSend } from '../src/result.js';
import { changeKey, createSentChanges } from '../src/sent-changes.js';

const contract = {
  ...identityPrincipalsListContract,
  output: z.object({ kind: z.literal('principals'), count: z.number().default(0) }),
};

describe('an operation', () => {
  it('releases what the contract read, not what arrived', () => {
    const operation = clientOperation(contract, {
      principals: { asked: {}, itself: 'states-no-fact-twice' },
    });

    expect(operation.accept({}, { kind: 'principals', surprise: 'unread' })).toMatchObject({
      kind: 'accepted',
      output: { kind: 'principals', count: 0 },
    });
  });

  it('turns an answer away when its check fails to run', () => {
    const cause = new Error('the check failed');
    const operation = clientOperation(contract, {
      principals: {
        asked: {},
        itself: () => {
          throw cause;
        },
      },
    });

    expect(operation.accept({}, { kind: 'principals' })).toEqual({
      kind: 'answers-something-else',
      cause,
    });
  });

  it('turns away a result kind that has no check', () => {
    const unchecked = clientOperation(contract, {} as never);

    expect(unchecked.accept({}, { kind: 'principals' })).toMatchObject({
      kind: 'answers-something-else',
      cause: new TypeError('no check covers the result kind principals'),
    });
  });
});

describe('what a caller asks for', () => {
  const operation = clientOperation(actionProposeContract, {
    accepted: {
      asked: { planId: 'not-repeated', planDigest: 'not-repeated', explanation: 'not-repeated' },
      itself: 'states-no-fact-twice',
    },
    rejected: 'names-no-subject',
  });
  const plan = { planId: `pln_${'1'.repeat(32)}`, planDigest: 'd'.repeat(64) };

  it('reads the fields with the contract and leaves the minted ones to the client', () => {
    expect(operation.ask({ ...plan, idempotencyKey: 'from-a-caller' })).toEqual(plan);
  });

  it('adds no minted field to a request that the daemon keeps no record of', () => {
    const reading = clientOperation(contract, {
      principals: { asked: {}, itself: 'states-no-fact-twice' },
    });

    expect(reading.ask({})).toEqual({});
  });

  it('refuses fields that the contract does not accept', () => {
    expect(() => operation.ask({ ...plan, planId: 'not-a-plan' })).toThrow(z.ZodError);
  });
});

describe('the memory of sent changes', () => {
  const change = changeKey({ operationId: 'a.change', input: {}, chosenKey: undefined });
  const stopped = (requestId: string): StoppedBeforeSend => ({
    kind: 'unavailable',
    operationId: 'a.change',
    requestId,
  });
  const exchanging = (requestId: string) => () =>
    Promise.resolve({ kind: 'stopped', result: stopped(requestId) } as const);

  it('keeps a later attempt when an earlier one is found unchanged', async () => {
    const memory = createSentChanges();
    const later: Promise<unknown>[] = [];
    const settled = (kind: string) => () => ({ kind });

    await Promise.all([
      memory.once(change, exchanging('one'), settled('refused')),
      memory.once(change, exchanging('one'), () => {
        later.push(memory.once(change, exchanging('two'), settled('succeeded')));
        return { kind: 'refused' };
      }),
    ]);
    await Promise.all(later);

    expect(
      await memory.once(change, exchanging('three'), (exchange) => ({
        kind: 'succeeded',
        exchange,
      })),
    ).toMatchObject({ exchange: { result: { requestId: 'two' } } });
  });
});
