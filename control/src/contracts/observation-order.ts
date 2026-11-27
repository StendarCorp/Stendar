const compareOrdered = <Value extends number | string>(left: Value, right: Value): -1 | 0 | 1 => {
  if (left === right) return 0;
  return left > right ? 1 : -1;
};

const subMillisecondDigits = (observedAt: string): string =>
  /\.\d{3}(\d*)/u.exec(observedAt)?.[1] ?? '';

const compareSubMillisecond = (left: string, right: string): -1 | 0 | 1 => {
  const leftDigits = subMillisecondDigits(left);
  const rightDigits = subMillisecondDigits(right);
  const width = Math.max(leftDigits.length, rightDigits.length);
  return compareOrdered(leftDigits.padEnd(width, '0'), rightDigits.padEnd(width, '0'));
};

export const compareObservationInstants = (left: string, right: string): -1 | 0 | 1 =>
  compareOrdered(Date.parse(left), Date.parse(right)) || compareSubMillisecond(left, right);

export const compareObservationTexts = (left: string, right: string): -1 | 0 | 1 =>
  compareObservationInstants(left, right) || compareOrdered(left, right);

export interface EvidenceSourcePosition {
  readonly sourceSequence: number | null;
  readonly observedAt: string;
}

export const compareEvidenceSource = (
  left: EvidenceSourcePosition,
  right: EvidenceSourcePosition,
): -1 | 0 | 1 => {
  if (left.sourceSequence !== null && right.sourceSequence !== null) {
    return (
      compareOrdered(left.sourceSequence, right.sourceSequence) ||
      compareObservationInstants(left.observedAt, right.observedAt)
    );
  }
  if (left.sourceSequence !== null) return 1;
  if (right.sourceSequence !== null) return -1;
  return compareObservationInstants(left.observedAt, right.observedAt);
};
