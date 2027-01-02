import { z } from 'zod';

type JsonSchema = boolean | ObjectSchema;

type ObjectSchema = {
  readonly $ref?: string;
  readonly $defs?: Readonly<Record<string, JsonSchema>>;
  readonly allOf?: readonly JsonSchema[];
  readonly anyOf?: readonly JsonSchema[];
  readonly oneOf?: readonly JsonSchema[];
  readonly const?: unknown;
  readonly enum?: readonly unknown[];
  readonly type?: string;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
  readonly required?: readonly string[];
  readonly items?: JsonSchema;
  readonly pattern?: string;
  readonly format?: string;
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minimum?: number;
  readonly exclusiveMinimum?: number;
};

const texts: readonly string[] = [
  'same-subject',
  'a'.repeat(64),
  '2026-12-24T01:00:00.000Z',
  '2026-12-24T01:00:00Z',
  '1.5',
  '10',
  'USD',
  'BTC-USD',
  'connections.read',
  'A'.repeat(43),
  'A'.repeat(86),
  '0'.repeat(16),
  '1234',
  'M2',
  '123456',
  'A'.repeat(22),
  'wss://example.com/',
  `stendar_credential_ncr_${'a'.repeat(32)}_${'A'.repeat(43)}`,
  ['0000', '0000', '0000', '0000', '0000'].join('-'),
  '+15551230000',
  'https://example.com/',
  '6f50a84a-d30a-4c33-9d2e-7f60a84ad30a',
];

class UnsampledSchema extends Error {}

const prefixedIdentifier = /^\^([a-z]+_)\[0-9a-f\]\{32\}\$$/u;

const textFor = (schema: ObjectSchema, path: string): string => {
  const { pattern, minLength = 0, maxLength = Infinity, format } = schema;
  const expression = pattern === undefined ? undefined : new RegExp(pattern, 'u');
  const prefix = pattern === undefined ? undefined : prefixedIdentifier.exec(pattern)?.[1];
  if (prefix !== undefined) return `${prefix}${'a'.repeat(32)}`;
  const found = texts.find(
    (text) =>
      text.length >= minLength &&
      text.length <= maxLength &&
      (expression === undefined || expression.test(text)) &&
      (format !== 'date-time' || !Number.isNaN(Date.parse(text))),
  );
  if (found === undefined) throw new UnsampledSchema(`${path}: ${JSON.stringify(schema)}`);
  return found;
};

const sampleOf = (schema: JsonSchema, root: ObjectSchema, path: string): unknown => {
  if (typeof schema === 'boolean') return {};
  if (schema.$ref !== undefined) {
    const name = schema.$ref.split('/').at(-1);
    const target = name === undefined ? undefined : root.$defs?.[name];
    if (target === undefined) throw new UnsampledSchema(`${path}: ${schema.$ref}`);
    return sampleOf(target, root, path);
  }
  if ('const' in schema) return schema.const;
  if (schema.enum !== undefined) return schema.enum[0];
  const branches = schema.anyOf ?? schema.oneOf;
  if (branches !== undefined) {
    const branch = branches.find((option) => typeof option === 'object' && option.type !== 'null');
    if (branch === undefined) throw new UnsampledSchema(path);
    return sampleOf(branch, root, path);
  }
  if (schema.allOf !== undefined) {
    return sampleOf(Object.assign({}, ...schema.allOf) as ObjectSchema, root, path);
  }
  if (schema.type === 'object') {
    return Object.fromEntries(
      Object.entries(schema.properties ?? {}).map(([name, property]) => [
        name,
        sampleOf(property, root, `${path}.${name}`),
      ]),
    );
  }
  if (schema.type === 'array') {
    return schema.items === undefined ? [] : [sampleOf(schema.items, root, `${path}[]`)];
  }
  if (schema.type === 'string') return textFor(schema, path);
  if (schema.type === 'integer' || schema.type === 'number') {
    return Math.max(1, schema.minimum ?? 1, (schema.exclusiveMinimum ?? 0) + 1);
  }
  if (schema.type === 'boolean') return true;
  return schema.type === 'null' ? null : {};
};

const jsonSchemaOf = (schema: z.ZodType): ObjectSchema =>
  z.toJSONSchema(schema, { io: 'output', unrepresentable: 'any' }) as ObjectSchema;

const eachChoice = (schema: JsonSchema, root: ObjectSchema, path: string): readonly unknown[] => {
  if (typeof schema === 'boolean') return [{}];
  if (schema.$ref !== undefined) {
    const target = root.$defs?.[schema.$ref.split('/').at(-1) ?? ''];
    if (target === undefined) throw new UnsampledSchema(`${path}: ${schema.$ref}`);
    return eachChoice(target, root, path);
  }
  const branches = schema.anyOf ?? schema.oneOf;
  if (branches !== undefined) return branches.flatMap((branch) => eachChoice(branch, root, path));
  if (schema.type === 'array' && schema.items !== undefined) {
    return eachChoice(schema.items, root, `${path}[]`).map((item) => [item]);
  }
  if (schema.type !== 'object') return [sampleOf(schema, root, path)];
  const choices = Object.entries(schema.properties ?? {}).map(
    ([name, property]) => [name, eachChoice(property, root, `${path}.${name}`)] as const,
  );
  const complete = Object.fromEntries(choices.map(([name, [first]]) => [name, first]));
  return [
    complete,
    ...choices.flatMap(([name, [, ...others]]) =>
      others.map((other) => ({ ...complete, [name]: other })),
    ),
    ...choices
      .filter(([name]) => schema.required?.includes(name) !== true)
      .map(([name]) => Object.fromEntries(Object.entries(complete).filter(([at]) => at !== name))),
  ];
};

export const sampleEachAsked = (schema: z.ZodType): readonly unknown[] => {
  const root = jsonSchemaOf(schema);
  return eachChoice(root, root, 'input').map((sample) => settledSample(schema, sample));
};

const variantsOf = (schema: JsonSchema): readonly ObjectSchema[] =>
  typeof schema === 'boolean'
    ? []
    : ((schema.anyOf ?? schema.oneOf)?.flatMap(variantsOf) ?? [schema]);

const kindsOf = (variant: ObjectSchema): readonly (string | undefined)[] => {
  const kind = variant.properties?.['kind'];
  if (typeof kind !== 'object') return [undefined];
  return 'const' in kind ? [String(kind.const)] : (kind.enum ?? []).map(String);
};

export interface SampledAnswer {
  readonly kind: string | undefined;
  readonly forms: readonly unknown[];
}

export const sampleAnswers = (schema: z.ZodType): readonly SampledAnswer[] => {
  const root = jsonSchemaOf(schema);
  return variantsOf(root).flatMap((variant) =>
    kindsOf(variant).map((kind) => ({
      kind,
      forms: eachChoice(variant, root, `output:${kind ?? ''}`).map((output) =>
        settledSample(
          schema,
          kind === undefined ? output : replaceAt(output, ['kind'], () => kind),
        ),
      ),
    })),
  );
};

type Issue = z.core.$ZodIssue;

const leavesOf = (issue: Issue): readonly Issue[] => {
  if (issue.code !== 'invalid_union') return [issue];
  const branches = issue.errors
    .map((branch) =>
      branch.flatMap((nested) =>
        leavesOf({ ...nested, path: [...issue.path, ...nested.path] } as Issue),
      ),
    )
    .filter(
      (branch) =>
        branch.length > 0 &&
        !branch.some(({ code, path }) => code === 'invalid_value' && path.at(-1) === 'kind'),
    )
    .toSorted((left, right) => left.length - right.length);
  return branches[0] ?? [issue];
};

const allLeavesOf = (issue: Issue): readonly Issue[] =>
  issue.code === 'invalid_union'
    ? issue.errors.flatMap((branch) =>
        branch.flatMap((nested) =>
          allLeavesOf({ ...nested, path: [...issue.path, ...nested.path] } as Issue),
        ),
      )
    : [issue];

const repaired = (current: unknown, issue: Issue): unknown => {
  if (issue.code === 'invalid_type') return issue.expected === 'boolean' ? true : '0.5';
  if (issue.code === 'invalid_value') return issue.values[0];
  if (issue.code === 'invalid_format' && issue.format === 'url') return 'https://example.com/';
  if (issue.code !== 'too_small') return current;
  const minimum = Number(issue.minimum);
  return Array.isArray(current)
    ? Array.from({ length: minimum }, (): unknown => current[0])
    : minimum;
};

export const replaceAt = (
  value: unknown,
  path: readonly PropertyKey[],
  change: (current: unknown) => unknown,
): unknown => {
  const [head, ...rest] = path;
  if (head === undefined) return change(value);
  if (Array.isArray(value)) {
    return value.map((item: unknown, index) =>
      index === Number(head) ? replaceAt(item, rest, change) : item,
    );
  }
  const fields = z.record(z.string(), z.unknown()).parse(value);
  return { ...fields, [String(head)]: replaceAt(fields[String(head)], rest, change) };
};

export const valueAt = (value: unknown, path: readonly PropertyKey[]): unknown =>
  path.reduce<unknown>(
    (current, part) =>
      Array.isArray(current)
        ? current[Number(part)]
        : z.record(z.string(), z.unknown()).parse(current)[String(part)],
    value,
  );

const settledSample = (schema: z.ZodType, sample: unknown): unknown => {
  let candidate = sample;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const parsed = schema.safeParse(candidate);
    if (parsed.success) return parsed.data;
    for (const issue of parsed.error.issues.flatMap(leavesOf)) {
      candidate = replaceAt(candidate, issue.path, (current) => repaired(current, issue));
    }
  }
  throw new UnsampledSchema(
    z.prettifyError(schema.safeParse(candidate).error ?? new z.ZodError([])),
  );
};

export interface Leaf {
  readonly path: readonly PropertyKey[];
  readonly value: string | number | boolean;
}

export const leaves = (value: unknown, path: readonly PropertyKey[] = []): readonly Leaf[] => {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return [{ path, value }];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => leaves(item, [...path, index]));
  }
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([name, field]) => leaves(field, [...path, name]));
};

const another = (value: Leaf['value']): Leaf['value'] => {
  if (typeof value === 'number') return value + 1;
  if (typeof value === 'boolean') return !value;
  if (/a{32}$/u.test(value)) return value.replace(/a{32}$/u, 'b'.repeat(32));
  if (value === '2026-12-24T01:00:00.000Z') return '2026-12-25T01:00:00.000Z';
  if (value === '0.5') return '0.25';
  if (value === '1.5') return '2.5';
  if (value === 'global') return 'control_change_category:policy';
  if (/^[1-9][0-9]*$/u.test(value)) return `${value}1`;
  if (/^[0-9a-f]{64}$/u.test(value)) return `${value.startsWith('0') ? '1' : '0'}${value.slice(1)}`;
  const renamed = value
    .replace('same-subject', 'other-subject')
    .replace('example.com', 'example.net')
    .replace(/^(BTC|USD)\b/u, 'ETH');
  return renamed === value ? `${value}_other` : renamed;
};

const listedAt = (schema: z.ZodType, value: unknown, path: readonly PropertyKey[]) => {
  const parsed = schema.safeParse(replaceAt(value, path, () => 'no such member'));
  return (parsed.error?.issues ?? [])
    .flatMap(allLeavesOf)
    .flatMap((issue) =>
      issue.code === 'invalid_value' && issue.path.join('.') === path.join('.')
        ? issue.values.filter((member) => typeof member === 'string')
        : [],
    );
};

export const alternatives = (
  schema: z.ZodType,
  value: unknown,
  { path, value: leaf }: Leaf,
): readonly unknown[] =>
  [...new Set([another(leaf), ...(typeof leaf === 'string' ? listedAt(schema, value, path) : [])])]
    .filter((member) => member !== leaf)
    .map((member) => replaceAt(value, path, () => member));
