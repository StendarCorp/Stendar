import { escapedTermsText } from '@stendar/control/contracts/decision-material';
import { isTerminalOutput } from './terminal-terms.js';

export interface ResultOutput {
  readonly write: (text: string) => unknown;
}

const indentStep = '  ';
const nestingLimit = 32;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const scalarText = (value: unknown): string => {
  if (typeof value === 'string') return value.length === 0 ? '""' : escapedTermsText(value);
  return escapedTermsText(JSON.stringify(value) ?? 'null');
};

const isNested = (value: unknown, depth: number): value is object =>
  depth < nestingLimit &&
  ((isRecord(value) && Object.keys(value).length > 0) ||
    (Array.isArray(value) && value.length > 0));

const nestedRows = (value: object, indent: string, depth: number): readonly string[] =>
  Array.isArray(value)
    ? value.flatMap((item: unknown) => itemRows(item, indent, depth))
    : objectRows(isRecord(value) ? value : {}, indent, depth);

const itemRows = (item: unknown, indent: string, depth: number): readonly string[] => {
  if (!isNested(item, depth + 1)) return [`${indent}- ${scalarText(item)}`];
  const nested = `${indent}${indentStep}`;
  const [first = '', ...rest] = nestedRows(item, nested, depth + 1);
  return [`${indent}- ${first.slice(nested.length)}`, ...rest];
};

const objectRows = (
  value: Readonly<Record<string, unknown>>,
  indent: string,
  depth: number,
): readonly string[] => {
  const fields = Object.entries(value).map(([key, field]) => ({
    label: `${escapedTermsText(key)}:`,
    field,
  }));
  const width = Math.max(
    0,
    ...fields.filter(({ field }) => !isNested(field, depth + 1)).map(({ label }) => label.length),
  );
  return fields.flatMap(({ label, field }) =>
    isNested(field, depth + 1)
      ? [`${indent}${label}`, ...nestedRows(field, `${indent}${indentStep}`, depth + 1)]
      : [`${indent}${label.padEnd(width)} ${scalarText(field)}`],
  );
};

export const renderResult = (value: Readonly<Record<string, unknown>>): string =>
  `${(Object.keys(value).length === 0 ? ['{}'] : objectRows(value, '', 0)).join('\n')}\n`;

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
