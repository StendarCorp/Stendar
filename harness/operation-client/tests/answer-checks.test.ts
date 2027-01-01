import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { AnyClientOperation } from '../src/operation.js';
import { clientOperations } from '../src/operations/index.js';
import { alternatives, leaves, type SampledAnswer } from './support/samples.js';
import { sampledPairs } from './support/sampled-pairs.js';
import { comparedAnswers, sameNameOtherMeaning } from './support/compared-answers.js';
import { uncheckedAnswers } from './support/unchecked-answers.js';

const FieldsSchema = z.record(z.string(), z.unknown());

const spelled = (path: readonly PropertyKey[]): string => path.map(String).join('.');

type Accept = (changed: unknown) => ReturnType<AnyClientOperation['accept']>;

const refused = ({ kind }: ReturnType<Accept>): boolean => kind === 'answers-something-else';

const compared = (
  schema: z.ZodType,
  value: unknown,
  accept: Accept,
  complete: (changed: unknown) => unknown = (changed) => changed,
): readonly string[] =>
  leaves(value)
    .filter((leaf) =>
      alternatives(schema, value, leaf).some(
        (changed) => schema.safeParse(complete(changed)).success && refused(accept(changed)),
      ),
    )
    .map(({ path }) => spelled(path));

const reasonFor = ({ checks }: AnyClientOperation, { kind }: SampledAnswer): unknown => {
  const check =
    typeof checks === 'object' && kind !== undefined ? FieldsSchema.parse(checks)[kind] : checks;
  return typeof check === 'string' ? check : undefined;
};

const withMintedFields =
  ({ contract }: AnyClientOperation) =>
  (asked: unknown): unknown => ({
    ...FieldsSchema.parse(asked),
    ...(contract.execution.kind === 'durable'
      ? { idempotencyKey: 'key-1', callerRequestId: 'request-1' }
      : {}),
  });

const unnamed: ReadonlySet<string> = new Set([
  'kind',
  'cursor',
  'limit',
  'sessionId',
  'challengeId',
  'challenge',
  'signature',
]);

const sharedNames = (asked: unknown, answer: unknown): readonly string[] => {
  const namesIn = (value: unknown) =>
    leaves(value)
      .filter(({ path }) => path[0] !== 'proof')
      .map(({ path }) => String(path.findLast((part) => typeof part === 'string')));
  const answered = new Set(namesIn(answer));
  return namesIn(asked).filter((name) => answered.has(name) && !unnamed.has(name));
};

const rows = clientOperations.flatMap((operation) =>
  sampledPairs(operation).map(({ name, sampled, asked, answer, mismatch }) => {
    const provenByPairing =
      mismatch !== undefined && refused(operation.accept(mismatch.asked, mismatch.answer));
    return {
      name,
      reason: reasonFor(operation, sampled),
      accepted: operation.acceptInput(withMintedFields(operation)(asked), answer).kind,
      compares: {
        asked: [
          ...compared(
            operation.contract.input,
            asked,
            (changed) => operation.accept(FieldsSchema.parse(changed), answer),
            withMintedFields(operation),
          ),
          ...(provenByPairing ? Object.keys(mismatch.of.asked ?? {}) : []),
        ],
        answer: [
          ...compared(operation.contract.output, answer, (changed) =>
            operation.accept(asked, changed),
          ),
          ...(provenByPairing ? Object.keys(mismatch.of.answer ?? {}) : []),
        ],
      },
      shared: sharedNames(asked, answer),
    };
  }),
);

const names = (found: readonly { readonly name: string }[]): readonly string[] =>
  found.map(({ name }) => name);

describe('the check on each kind of answer', () => {
  it('accepts a valid answer about what was asked', () => {
    expect(names(rows.filter(({ accepted }) => accepted !== 'accepted'))).toEqual([]);
  });

  it('refuses the same answer about anything else', () => {
    const proven = new Set(
      names(rows.filter(({ compares }) => compares.asked.length > 0 || compares.answer.length > 0)),
    );
    expect(
      names(rows.filter(({ name, reason }) => reason === undefined && !proven.has(name))),
    ).toEqual([]);
  });

  it('compares every listed field, and no listed field is missing', () => {
    const compares = Object.groupBy(
      rows.filter(({ reason }) => reason === undefined),
      ({ name }) => name,
    );
    expect(
      Object.entries(compares).map(([name, found = []]) => {
        const fields = (side: 'asked' | 'answer') =>
          [...new Set(found.flatMap(({ compares: sides }) => sides[side]))].toSorted();
        return [name, fields('asked'), fields('answer')];
      }),
    ).toEqual(comparedAnswers);
  });

  it('leaves out a field that the request and the answer both name only where listed', () => {
    const overlooked = rows.flatMap(({ name, reason, compares, shared }) =>
      reason === 'names-another-subject'
        ? []
        : shared
            .filter((field) => !compares.asked.some((path) => path.split('.').includes(field)))
            .map((field) => `${name}: ${field}`),
    );
    expect([...new Set(overlooked)].toSorted()).toEqual(sameNameOtherMeaning.toSorted());
  });

  it.each(['asks-about-no-subject', 'names-no-subject', 'names-another-subject'] as const)(
    'compares nothing because the answer %s only for the listed answers',
    (reason) => {
      const listed = Object.entries(uncheckedAnswers[reason]).flatMap(([operationId, kinds]) =>
        kinds.map((kind) => `${operationId} ${kind}`),
      );
      const unchecked = new Set(names(rows.filter((row) => row.reason === reason)));
      expect([...unchecked].toSorted()).toEqual(listed.toSorted());
    },
  );
});
