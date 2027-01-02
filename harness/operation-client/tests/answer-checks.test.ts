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
import { alternatives, leaves, replaceAt, valueAt } from './support/samples.js';
import {
  askedVariants,
  type Fields,
  sampledPairs,
  type SampledPair,
  withMintedFields,
} from './support/sampled-pairs.js';

const FieldsSchema = z.record(z.string(), z.unknown());
const ListSchema = z.array(z.unknown());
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

const shortened = (path: readonly PropertyKey[]): string =>
  spelled(path).split('.').slice(0, 3).join('.');

const answeredOtherwise = (
  operation: AnyClientOperation,
  found: readonly SampledPair[],
): readonly string[] => {
  const compared = new Set<string>();
  for (const { asked, answer } of found) {
    for (const leaf of leaves(answer)) {
      if (compared.has(shortened(leaf.path))) continue;
      const refused = alternatives(operation.contract.output, answer, leaf).some(
        (changed) => operation.accept(asked, changed).kind === 'answers-something-else',
      );
      if (refused) compared.add(shortened(leaf.path));
    }
  }
  return [...compared].toSorted();
};

const besideIts = (
  answer: unknown,
  changed: unknown,
  list: readonly PropertyKey[],
): readonly unknown[] => {
  const own = ListSchema.parse(valueAt(answer, list));
  const other = ListSchema.parse(valueAt(changed, list));
  return [
    [...own, ...other],
    [...other, ...own],
  ].map((items) => replaceAt(answer, list, () => items));
};

const acceptedBeside = (
  operation: AnyClientOperation,
  { asked, answer }: SampledPair,
): readonly string[] =>
  leaves(answer).flatMap((leaf) => {
    const index = leaf.path.findIndex((part) => typeof part === 'number');
    return index === -1
      ? []
      : alternatives(operation.contract.output, answer, leaf)
          .filter((changed) => operation.accept(asked, changed).kind === 'answers-something-else')
          .flatMap((changed) => besideIts(answer, changed, leaf.path.slice(0, index)))
          .filter((both) => operation.accept(asked, both).kind === 'accepted')
          .map(() => spelled(leaf.path));
  });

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

  it('is listed for every kind of answer that can be checked', () => {
    expect(answers.map(({ name }) => name)).toEqual(comparedAnswers.map(([name]) => name));
  });

  it.each(answers)(
    'compares every listed field of $name, and no other',
    ({ operation, name, found, fields }) => {
      expect([name, fields.toSorted(), answeredOtherwise(operation, found)]).toEqual(
        comparedAnswers.find(([listed]) => listed === name),
      );
    },
  );

  it.each(answers)(
    'refuses a list in $name that holds a refused item beside the right one, in either order',
    ({ operation, found }) => {
      expect(found.flatMap((pair) => acceptedBeside(operation, pair))).toEqual([]);
    },
  );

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
