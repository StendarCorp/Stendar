export const METER_KINDS = ['source', 'matcher'] as const;
export type MeterKind = (typeof METER_KINDS)[number];

export const MEASURES = {
  source: ['executed source', 'native builtin work'],
  matcher: ['regex matcher steps', 'native builtin work'],
} as const satisfies Record<MeterKind, readonly string[]>;

type Measure = (typeof MEASURES)[MeterKind][number];
export type WorkMeasures = Readonly<Record<Measure, number>>;
