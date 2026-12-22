import { isDeepStrictEqual } from 'node:util';

import { Schema } from 'effect';

import { fieldOf } from '../unknown-fields.ts';

export const registryPath = 'scripts/ci/mistakes/cases.json';

const mistakeCaseSchema = Schema.Struct({
  id: Schema.String,
  implementation: Schema.String,
  edit: Schema.Struct({ find: Schema.String, replace: Schema.String }),
  assertion: Schema.Struct({ file: Schema.String, test: Schema.String }),
  difference: Schema.Struct({ expected: Schema.String, actual: Schema.String }),
  unaffected: Schema.Array(Schema.String),
  secondsPerRun: Schema.Number,
});
const registrySchema = Schema.Struct({ cases: Schema.Array(mistakeCaseSchema) });

export type MistakeCase = typeof mistakeCaseSchema.Type;

const selectionTriggers = ['implementation', 'test', 'case', 'runner'] as const;

export const selectedCaseSchema = Schema.Struct({
  ...mistakeCaseSchema.fields,
  selectedBy: Schema.Array(Schema.Literals(selectionTriggers)),
});

export type SelectedCase = typeof selectedCaseSchema.Type;

export function decodeCases(json: string): readonly MistakeCase[] {
  const { cases } = Schema.decodeUnknownSync(registrySchema, { onExcessProperty: 'error' })(
    JSON.parse(json),
  );
  const ids = new Set<string>();
  for (const { id } of cases) {
    if (!/^[a-z0-9-]+$/u.test(id) || ids.has(id))
      throw new Error(`Expected one lowercase, hyphenated id per mistake case, found ${id}`);
    ids.add(id);
  }
  return cases;
}

export function earlierCases(json: string): readonly unknown[] {
  const cases = fieldOf(JSON.parse(json), 'cases');
  return Array.isArray(cases) ? cases : [];
}

export function selectCases({
  cases,
  earlier,
  changed,
  runnerFiles,
}: {
  readonly cases: readonly MistakeCase[];
  readonly earlier: readonly unknown[];
  readonly changed: readonly string[];
  readonly runnerFiles: readonly string[];
}): SelectedCase[] {
  const paths = new Set(changed);
  const runnerChanged = runnerFiles.some((file) => paths.has(file));
  return cases.flatMap((mistake): SelectedCase[] => {
    const holds: Readonly<Record<(typeof selectionTriggers)[number], boolean>> = {
      implementation: paths.has(mistake.implementation),
      test: paths.has(mistake.assertion.file),
      case: !earlier.some((known) => isDeepStrictEqual(known, mistake)),
      runner: runnerChanged,
    };
    const selectedBy = selectionTriggers.filter((trigger) => holds[trigger]);
    return selectedBy.length > 0 ? [{ ...mistake, selectedBy }] : [];
  });
}

export function applyEdit(source: string, { find, replace }: MistakeCase['edit']): string | null {
  if (find === '' || find === replace) return null;
  const [before, after, ...more] = source.split(find);
  return before === undefined || after === undefined || more.length > 0
    ? null
    : `${before}${replace}${after}`;
}
