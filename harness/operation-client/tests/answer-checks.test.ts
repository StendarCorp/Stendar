import { canonicalJsonSha256 } from '@stendar/control/contracts';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { AnyClientOperation } from '../src/operation.js';
import { clientOperations } from '../src/operations/index.js';
import {
  comparedAnswers,
  fixedByTheContract,
  formsAnsweredAlike,
  nothingAskedWhenOmitted,
  partsNotRepeated,
  sameNameOtherMeaning,
} from './support/compared-answers.js';
import { alternatives, leaves } from './support/samples.js';
import {
  askedVariants,
  type Fields,
  sampledPairs,
  type SampledPair,
  withMintedFields,
} from './support/sampled-pairs.js';

const FieldsSchema = z.record(z.string(), z.unknown());
const FieldChecksSchema = z.object({ asked: FieldsSchema });

const different = (left: unknown, right: unknown): boolean =>
  canonicalJsonSha256(left) !== canonicalJsonSha256(right);

const spelled = (path: readonly PropertyKey[]): string =>
  path.filter((part) => typeof part === 'string').join('.');

const unique = (found: readonly string[]): readonly string[] => [...new Set(found)].toSorted();

const without = (fields: Fields, field: string): Fields =>
  Object.fromEntries(Object.entries(fields).filter(([name]) => name !== field));

interface Change {
  readonly field: string;
  readonly path: string;
  readonly refused: boolean;
}

const askedOtherwise = (
  operation: AnyClientOperation,
  { asked, answer }: SampledPair,
): readonly Change[] =>
  leaves(asked).flatMap((leaf) =>
    alternatives(operation.contract.input, asked, leaf)
      .map((changed) => operation.acceptInput(withMintedFields(operation, changed), answer).kind)
      .filter((kind) => kind !== 'breaks-contract')
      .map((kind) => ({
        field: String(leaf.path[0]),
        path: spelled(leaf.path),
        refused: kind === 'answers-something-else',
      })),
  );

const answeredOtherwise = (
  operation: AnyClientOperation,
  { asked, answer }: SampledPair,
): readonly string[] =>
  leaves(answer)
    .filter((leaf) =>
      alternatives(operation.contract.output, answer, leaf).some(
        (changed) => operation.accept(asked, changed).kind === 'answers-something-else',
      ),
    )
    .map(({ path }) => spelled(path).split('.').slice(0, 3).join('.'));

const proofs: ReadonlySet<string> = new Set([
  'kind',
  'cursor',
  'limit',
  'sessionId',
  'challengeId',
  'challenge',
  'signature',
]);

const namesIn = (value: unknown): readonly string[] =>
  leaves(value)
    .filter(({ path }) => path[0] !== 'proof')
    .map(({ path }) => String(path.findLast((part) => typeof part === 'string')))
    .filter((name) => !proofs.has(name));

const answers = clientOperations.flatMap((operation) => {
  const pairs = sampledPairs(operation);
  return Object.values(Object.groupBy(pairs, ({ name }) => name)).flatMap((found = []) => {
    const [first] = found;
    if (first === undefined) return [];
    const check = FieldsSchema.parse(operation.checks)[first.kind];
    if (typeof check === 'string') return [];
    const checked = FieldChecksSchema.parse(check).asked;
    const fields = Object.keys(checked).filter((field) => typeof checked[field] === 'function');
    const changes = found.flatMap((pair) => askedOtherwise(operation, pair));
    const exchanges = found.flatMap((pair) =>
      found.map(({ asked }) => ({
        fields: fields.filter(
          (field) =>
            asked[field] !== undefined &&
            pair.asked[field] !== undefined &&
            different(asked[field], pair.asked[field]),
        ),
        refused: operation.accept(asked, pair.answer).kind === 'answers-something-else',
      })),
    );
    return [{ operation, name: first.name, found, fields, changes, exchanges }];
  });
});

const listedFor = (
  list: (answer: (typeof answers)[number]) => readonly string[],
): readonly string[] =>
  unique(answers.flatMap((answer) => list(answer).map((entry) => `${answer.name}: ${entry}`)));

describe('the check on each kind of answer', () => {
  it('accepts a valid answer about what was asked, in every form the request can take', () => {
    const turnedAway = clientOperations.flatMap((operation) =>
      sampledPairs(operation).filter(
        ({ asked, answer }) =>
          operation.acceptInput(withMintedFields(operation, asked), answer).kind !== 'accepted',
      ),
    );
    expect(turnedAway).toEqual([]);
  });

  it('is tried with every form the request can take', () => {
    const untried = clientOperations.flatMap((operation) => {
      const tried = answers
        .filter((answer) => answer.operation === operation)
        .flatMap(({ found }) => found.map(({ asked }) => canonicalJsonSha256(asked)));
      return tried.length === 0
        ? []
        : askedVariants(operation).filter((asked) => !tried.includes(canonicalJsonSha256(asked)));
    });
    expect(untried).toEqual([]);
  });

  it('compares every listed field, and no listed field is missing', () => {
    expect(
      answers.map(({ operation, name, found, fields }) => [
        name,
        fields.toSorted(),
        unique(found.flatMap((pair) => answeredOtherwise(operation, pair))),
      ]),
    ).toEqual(comparedAnswers);
  });

  it('refuses the same answer when any part of a compared field is asked otherwise, except where listed', () => {
    expect(
      listedFor(({ fields, changes }) =>
        changes
          .filter(({ field, refused }) => fields.includes(field) && !refused)
          .map(({ path }) => path),
      ),
    ).toEqual(partsNotRepeated);
  });

  it('refuses the answer to another form of the request except where listed', () => {
    expect(
      listedFor(({ exchanges }) =>
        exchanges
          .filter(({ fields, refused }) => fields.length > 0 && !refused)
          .map(({ fields }) => fields.join(' ')),
      ),
    ).toEqual(formsAnsweredAlike);
  });

  it('proves the comparison of each field unless the contract allows only one value', () => {
    expect(
      listedFor(({ fields, changes, exchanges }) =>
        fields.filter(
          (field) =>
            !changes.some((change) => change.field === field && change.refused) &&
            !exchanges.some((exchange) => exchange.fields.includes(field)),
        ),
      ),
    ).toEqual(fixedByTheContract);
  });

  it('accepts any value for an omitted field only where listed', () => {
    expect(
      listedFor(({ operation, found, fields }) =>
        found.flatMap(({ asked, answer }) =>
          fields.filter(
            (field) =>
              asked[field] !== undefined &&
              operation.acceptInput(withMintedFields(operation, without(asked, field)), answer)
                .kind === 'accepted',
          ),
        ),
      ),
    ).toEqual(nothingAskedWhenOmitted);
  });

  it('leaves out a field that the request and the answer both name only where listed', () => {
    expect(
      listedFor(({ found, fields }) =>
        found.flatMap(({ asked, answer }) => {
          const answered = namesIn(answer);
          return Object.entries(asked)
            .filter(([field]) => !fields.includes(field))
            .flatMap(([field, value]) => namesIn({ [field]: value }))
            .filter((name) => answered.includes(name));
        }),
      ),
    ).toEqual(sameNameOtherMeaning);
  });
});
