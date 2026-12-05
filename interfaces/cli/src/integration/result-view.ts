import { isTerminalOutput } from './terminal-terms.js';

export interface ResultOutput {
  readonly write: (text: string) => unknown;
}

type Scalar = null | boolean | number | string;

const indentStep = '  ';

const acronyms: Readonly<Record<string, string>> = {
  api: 'API',
  id: 'ID',
  ids: 'IDs',
  ip: 'IP',
  mcp: 'MCP',
  os: 'OS',
  pid: 'PID',
  qr: 'QR',
  ssh: 'SSH',
  tls: 'TLS',
  url: 'URL',
  usd: 'USD',
  wsl: 'WSL',
};

const outsidePrintableAscii = /[^\x20-\x7e]/gu;

const shown = (text: string): string =>
  text.replace(outsidePrintableAscii, (character) =>
    Array.from(
      { length: character.length },
      (_, index) => `\\u${character.charCodeAt(index).toString(16).padStart(4, '0')}`,
    ).join(''),
  );

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isScalar = (value: unknown): value is Scalar =>
  value === null ||
  typeof value === 'boolean' ||
  typeof value === 'number' ||
  typeof value === 'string';

const phrase = (name: string): string => {
  const words = name
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .split(/[\s_-]+/u)
    .filter((word) => word.length > 0)
    .map((word) => acronyms[word.toLowerCase()] ?? word.toLowerCase());
  const [first, ...rest] = words;
  if (first === undefined) return shown(name);
  return shown([`${first.charAt(0).toUpperCase()}${first.slice(1)}`, ...rest].join(' '));
};

const scalarText = (value: Scalar): string => {
  if (value === null) return 'none';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'number') return String(value);
  return shown(value);
};

const isMultiline = (value: unknown): value is string =>
  typeof value === 'string' && value.includes('\n');

const isRow = (value: unknown): value is Scalar => isScalar(value) && !isMultiline(value);

const kindOf = (value: Readonly<Record<string, unknown>>): string | undefined =>
  typeof value.kind === 'string' ? value.kind : undefined;

const fieldsOf = (
  value: Readonly<Record<string, unknown>>,
): readonly (readonly [string, unknown])[] =>
  Object.entries(value).filter(
    ([key, field]) => field !== undefined && !(key === 'kind' && kindOf(value) !== undefined),
  );

const textBlock = (text: string, indent: string): readonly string[] =>
  text.split('\n').map((line) => `${indent}${shown(line)}`);

const valueRows = (value: unknown, indent: string): readonly string[] => {
  if (isRecord(value)) return objectRows(value, indent);
  if (Array.isArray(value)) return listRows(value, indent);
  if (isMultiline(value)) return textBlock(value, indent);
  return isScalar(value) ? [`${indent}${scalarText(value)}`] : [];
};

const itemRows = (item: unknown, indent: string): readonly string[] => {
  const nested = `${indent}${indentStep}`;
  if (isRow(item)) return [`${indent}- ${scalarText(item)}`];
  const kind = isRecord(item) ? kindOf(item) : undefined;
  const rows = valueRows(item, nested);
  if (kind !== undefined) return [`${indent}- ${phrase(kind)}`, ...rows];
  const [first, ...rest] = rows;
  return first === undefined
    ? [`${indent}- none`]
    : [`${indent}- ${first.slice(nested.length)}`, ...rest];
};

const listRows = (items: readonly unknown[], indent: string): readonly string[] =>
  items.flatMap((item) => itemRows(item, indent));

const objectRows = (
  value: Readonly<Record<string, unknown>>,
  indent: string,
): readonly string[] => {
  const fields = fieldsOf(value);
  const width = Math.max(
    0,
    ...fields.filter(([, field]) => isRow(field)).map(([key]) => phrase(key).length + 1),
  );
  const nested = `${indent}${indentStep}`;
  return fields.flatMap(([key, field]): readonly string[] => {
    const label = `${phrase(key)}:`;
    if (isRow(field)) return [`${indent}${label.padEnd(width)} ${scalarText(field)}`];
    if (Array.isArray(field) && field.length === 0) return [`${indent}${label} none`];
    const kind = isRecord(field) ? kindOf(field) : undefined;
    return [
      kind === undefined ? `${indent}${label}` : `${indent}${label} ${phrase(kind)}`,
      ...valueRows(field, nested),
    ];
  });
};

const resultRows = (value: Readonly<Record<string, unknown>>): readonly string[] => {
  const fields = Object.keys(value);
  if (fields.length === 2 && typeof value.requestId === 'string' && isRecord(value.result)) {
    return [...resultRows(value.result), ...objectRows({ requestId: value.requestId }, '')];
  }
  const kind = kindOf(value);
  return kind === undefined
    ? objectRows(value, '')
    : [phrase(kind), ...objectRows(value, indentStep)];
};

export const renderResult = (value: Readonly<Record<string, unknown>>): string =>
  `${resultRows(value).join('\n')}\n`;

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

export const resultOutput = (stdout: ResultOutput & object, json: () => boolean): ResultOutput => {
  const terminal = isTerminalOutput(stdout);
  return {
    write: (text) => stdout.write(terminal && !json() ? readableText(text) : text),
  };
};
