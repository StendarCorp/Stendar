export interface Span {
  readonly start: number;
  readonly end: number;
}

export const appendEndOrderedSpan = (coverage: Span[], span: Span): void => {
  let start = span.start;
  let last = coverage.at(-1);
  while (last !== undefined && last.end >= start) {
    start = Math.min(start, last.start);
    coverage.pop();
    last = coverage.at(-1);
  }
  coverage.push({ start, end: span.end });
};

export const forwardSpanCoverage = (coverage: readonly Span[]) => {
  let next = 0;
  return (position: number): boolean => {
    let span = coverage[next];
    while (span !== undefined && span.end <= position) {
      next += 1;
      span = coverage[next];
    }
    return span !== undefined && span.start <= position;
  };
};
