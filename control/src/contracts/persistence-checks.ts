export const sqlList = (values: readonly string[]): string =>
  values.map((value) => `'${value}'`).join(', ');

export const generatedIdCheck = (column: string, prefix: string): string => {
  const hexStart = prefix.length + 2;
  const length = prefix.length + 1 + 32;
  return `(length(${column}) = ${String(length)} AND ${column} GLOB '${prefix}_[0-9a-f]*' AND substr(${column}, ${String(hexStart)}) NOT GLOB '*[^0-9a-f]*')`;
};

export const safeTokenCheck = (column: string): string =>
  `(length(${column}) BETWEEN 1 AND 128 AND ${column} GLOB '[A-Za-z0-9]*' AND ${column} NOT GLOB '*[^A-Za-z0-9._:@-]*')`;

export const canonicalDecimalCheck = (column: string): string => {
  const fractionBound = `(instr(${column}, '.') = 0 OR (length(${column}) - instr(${column}, '.') <= 18 AND substr(${column}, length(${column}), 1) <> '0'))`;
  const integerBound = `((instr(${column}, '.') = 0 AND length(${column}) <= 18) OR instr(${column}, '.') BETWEEN 2 AND 19)`;
  return `(typeof(${column}) = 'text' AND length(${column}) BETWEEN 1 AND 37 AND ${column} NOT GLOB '*[^0-9.]*' AND ${column} NOT GLOB '.*' AND ${column} NOT GLOB '*.' AND ${column} NOT GLOB '*.*.*' AND (${column} GLOB '[1-9]*' OR ${column} = '0' OR ${column} GLOB '0.[0-9]*') AND ${column} NOT GLOB '0[0-9]*' AND ${fractionBound} AND ${integerBound})`;
};

export const nullableDecimalCheck = (column: string): string =>
  `(${column} IS NULL OR ${canonicalDecimalCheck(column)})`;

export const canonicalTimestampCheck = (column: string): string =>
  `(length(${column}) = 24 AND ${column} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T[0-9][0-9]:[0-9][0-9]:[0-9][0-9].[0-9][0-9][0-9]Z' AND substr(${column}, 12, 2) <= '23' AND strftime('%Y-%m-%dT%H:%M:%fZ', ${column}) IS ${column})`;
