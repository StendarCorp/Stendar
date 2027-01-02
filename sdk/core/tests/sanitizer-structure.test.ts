import { describe, expect, it } from 'vitest';

import { createErrorTextSanitizer } from '../src/errors.js';
import type { SanitizerWorkKind } from '../src/sanitizer-work.js';
import { scanStructuralBoundaries } from '../src/structural-boundaries.js';

describe('error text sanitizer', () => {
  it('bounds aggregate work across tag, assignment, quote, group and holder redaction', () => {
    const input = [
      'Visitor log from the reading room',
      'password="visitor note", route: east',
      'seed=[north, east], status: open',
      '"cookie: visitor pass", next: west',
      '<token>reading room</token>',
      '<map name="token">visitor map</map>',
      'Catalog link: https://reader:card@catalog.example.test',
    ].join('\n');
    const expected = [
      'Visitor log from the reading room',
      'password="[REDACTED]", route: east',
      'seed=[REDACTED], status: open',
      '"cookie: [REDACTED]", next: west',
      '<token>[REDACTED]</token>',
      '<map name="token">[REDACTED]</map>',
      'Catalog link: https://[REDACTED]@catalog.example.test',
    ].join('\n');
    let scans = 0;
    let scannedUnits = 0;
    let retainedSlots = 0;
    const counts = new Map<SanitizerWorkKind, number>();
    const count = (kind: SanitizerWorkKind): number => counts.get(kind) ?? 0;
    const sanitize = createErrorTextSanitizer(
      (source) => {
        scans += 1;
        scannedUnits += typeof source === 'string' ? source.length : source.text.length;
        const rows = scanStructuralBoundaries(source);
        retainedSlots += rows.retainedSlots;
        return rows;
      },
      (kind, amount) => {
        counts.set(kind, count(kind) + amount);
      },
    );
    expect(sanitize(input)).toBe(expected);
    expect(scans).toBe(1);
    expect(scannedUnits).toBeLessThanOrEqual(input.length);
    expect(retainedSlots).toBeLessThanOrEqual(72);
    expect(count('projectionVisits')).toBeGreaterThan(0);
    const observedWork =
      count('detectorStages') +
      count('detectorInputUnits') +
      count('candidateChecks') +
      count('recoveryCalls') +
      count('discoveredSpans') +
      count('structureInputUnits') +
      count('structuralRowReads') +
      count('mergeCalls') +
      count('mergeVisits') +
      count('projectionVisits') +
      count('renderCalls') +
      count('renderSpanVisits') +
      count('coordinateSlots');
    const modeledWork =
      count('modeledDetectorUnits') + count('modeledOrderVisits') + count('renderedUnits');
    expect(observedWork + modeledWork).toBeLessThanOrEqual(7582);
    expect(count('detectorStages')).toBe(5);
    expect(count('structuralRowReads')).toBeGreaterThan(0);
    expect(count('structuralRowReads')).toBeLessThanOrEqual(330);
    expect(count('mergeCalls')).toBeLessThanOrEqual(4);
    expect(count('coordinateSlots')).toBeLessThanOrEqual(11);
    expect(count('selectedArraySlots')).toBeLessThanOrEqual(696);
  });
});
