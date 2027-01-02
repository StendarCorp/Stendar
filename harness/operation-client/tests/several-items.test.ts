import { describe, expect, it } from 'vitest';
import { settingsOperations } from '../src/operations/approvals.js';
import { ownerOperations } from '../src/operations/identity.js';
import { sampledPairs } from './support/sampled-pairs.js';
import { replaceAt } from './support/samples.js';

const readBindings = (asked: readonly string[], answered: readonly string[]) =>
  settingsOperations.readControls.acceptInput(
    { bindingIds: asked },
    { kind: 'controls', controls: answered.map((bindingId) => ({ kind: 'none', bindingId })) },
  ).kind;

describe('the capability controls of several bindings', () => {
  it.each([
    ['in the order asked', ['first', 'second']],
    ['in another order', ['second', 'first']],
  ])('fit with each binding once, %s', (_order, answered) => {
    expect(readBindings(['first', 'second'], answered)).toBe('accepted');
  });

  it.each([
    ['one is missing', ['first']],
    ['one takes the place of the other', ['first', 'first']],
    ['one is repeated beside the other', ['first', 'second', 'second']],
    ['one is foreign', ['first', 'third']],
    ['a foreign one is added', ['first', 'second', 'third']],
    ['none is there', []],
  ])('do not fit when %s', (_difference, answered) => {
    expect(readBindings(['first', 'second'], answered)).toBe('answers-something-else');
  });
});

const pairOf = (operation: Parameters<typeof sampledPairs>[0], kind: string) => {
  const pair = sampledPairs(operation).find((sampled) => sampled.kind === kind);
  if (pair === undefined) throw new Error(`no ${kind} answer is sampled`);
  return pair;
};

const scoped = [
  ['created', ownerOperations.createAssociation],
  ['restricted', ownerOperations.restrictAssociation],
] as const;

describe.each(scoped)('the scopes of an association that was %s', (kind, operation) => {
  const { asked, answer } = pairOf(operation, kind);
  const recorded = (scopes: readonly string[]) =>
    operation.acceptInput(
      { ...asked, scopes: ['actions:read', 'audit:read'] },
      replaceAt(answer, ['association', 'scopes'], () => scopes),
    ).kind;

  it.each([
    ['in the order asked', ['actions:read', 'audit:read']],
    ['in another order', ['audit:read', 'actions:read']],
  ])('fit %s', (_order, scopes) => {
    expect(recorded(scopes)).toBe('accepted');
  });

  it.each([
    ['one is missing', ['actions:read']],
    ['one takes the place of the other', ['actions:read', 'actions:read']],
    ['one is foreign', ['actions:read', 'audit:verify']],
    ['a foreign one is added', ['actions:read', 'audit:read', 'audit:verify']],
  ])('do not fit when %s', (_difference, scopes) => {
    expect(recorded(scopes)).toBe('answers-something-else');
  });
});
