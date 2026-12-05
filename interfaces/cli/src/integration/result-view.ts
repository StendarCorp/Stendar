import { quotedTermsText } from '@stendar/control/contracts/decision-material';
import { isTerminalOutput } from './terminal-terms.js';

export interface ResultOutput {
  readonly write: (text: string) => unknown;
}

const indentStep = '  ';
const nestingLimit = 32;
const tooDeep = '[nested too deep to show here, run the command with --json]';
const printableToken = /^[\x21-\x7e]+$/u;
const quoteOrBackslash = /["\\]/u;
const spelledLikeOtherJson =
  /^(?:null|true|false)$|^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$|^[[{]/u;

type Shape =
  | { readonly kind: 'record'; readonly fields: readonly (readonly [string, unknown])[] }
  | { readonly kind: 'list'; readonly items: readonly unknown[] }
  | { readonly kind: 'scalar'; readonly text: string };

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const shownText = (value: string): string =>
  printableToken.test(value) && !quoteOrBackslash.test(value) && !spelledLikeOtherJson.test(value)
    ? value
    : quotedTermsText(value);

const shapeOf = (value: unknown, depth: number): Shape => {
  if (typeof value === 'string') return { kind: 'scalar', text: shownText(value) };
  if (Array.isArray(value)) {
    if (value.length === 0) return { kind: 'scalar', text: '[]' };
    return depth < nestingLimit
      ? { kind: 'list', items: value }
      : { kind: 'scalar', text: tooDeep };
  }
  if (isRecord(value)) {
    const fields = Object.entries(value);
    if (fields.length === 0) return { kind: 'scalar', text: '{}' };
    return depth < nestingLimit ? { kind: 'record', fields } : { kind: 'scalar', text: tooDeep };
  }
  return {
    kind: 'scalar',
    text: typeof value === 'number' || typeof value === 'boolean' ? String(value) : 'null',
  };
};

const shapeRows = (shape: Shape, indent: string, depth: number): readonly string[] => {
  switch (shape.kind) {
    case 'scalar':
      return [`${indent}${shape.text}`];
    case 'list':
      return shape.items.flatMap((item) => itemRows(item, indent, depth));
    case 'record':
      return fieldRows(shape.fields, indent, depth);
  }
};

const itemRows = (item: unknown, indent: string, depth: number): readonly string[] => {
  const nested = `${indent}${indentStep}`;
  const [first = '', ...rest] = shapeRows(shapeOf(item, depth + 1), nested, depth + 1);
  return [`${indent}- ${first.slice(nested.length)}`, ...rest];
};

const fieldRows = (
  fields: readonly (readonly [string, unknown])[],
  indent: string,
  depth: number,
): readonly string[] => {
  const rows = fields.map(([key, field]) => ({
    label: `${shownText(key)}:`,
    shape: shapeOf(field, depth + 1),
  }));
  const width = Math.max(
    0,
    ...rows.filter(({ shape }) => shape.kind === 'scalar').map(({ label }) => label.length),
  );
  return rows.flatMap(({ label, shape }) =>
    shape.kind === 'scalar'
      ? [`${indent}${label.padEnd(width)} ${shape.text}`]
      : [`${indent}${label}`, ...shapeRows(shape, `${indent}${indentStep}`, depth + 1)],
  );
};

export const renderResult = (value: Readonly<Record<string, unknown>>): string =>
  `${shapeRows(shapeOf(value, 0), '', 0).join('\n')}\n`;

type PrintedLine =
  | { readonly kind: 'result'; readonly result: Readonly<Record<string, unknown>> }
  | { readonly kind: 'text' };

const printedLine = (line: string): PrintedLine => {
  if (!line.startsWith('{')) return { kind: 'text' };
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? { kind: 'result', result: parsed } : { kind: 'text' };
  } catch {
    return { kind: 'text' };
  }
};

const readableText = (text: string): string => {
  const lines = text.split('\n');
  const unfinished = lines.pop() ?? '';
  return [
    ...lines.map((line) => {
      const printed = printedLine(line);
      return printed.kind === 'result' ? renderResult(printed.result) : `${line}\n`;
    }),
    unfinished,
  ].join('');
};

export const jsonFlag = '--json';

export const requestsJson = (tokens: readonly string[]): boolean => {
  const end = tokens.indexOf('--');
  return (end === -1 ? tokens : tokens.slice(0, end)).includes(jsonFlag);
};

export const resultOutput = (stdout: ResultOutput, json: () => boolean): ResultOutput => {
  const terminal = isTerminalOutput(stdout);
  return {
    write: (text) => stdout.write(terminal && !json() ? readableText(text) : text),
  };
};
