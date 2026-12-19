import { describe, expect, it } from 'vitest';

import { STENDAR_SECRET_PREFIXES } from '../src/secret-forms.js';
import { baselinePlainShapeFinder, sensitiveValueSpans } from '../src/secret-shape-spans.js';

describe('secret-shape spans', () => {
  it('preserves the span boundaries of ordinary token and URL forms', () => {
    const token = `${STENDAR_SECRET_PREFIXES.agent}sample_label`;
    const urlUserInfo = 'visitor:sample_label';
    const text = `Agent ${token}; route https://${urlUserInfo}@docs.example/map`;
    expect(sensitiveValueSpans(text).map(({ start, end }) => text.slice(start, end))).toEqual([
      token,
      urlUserInfo,
    ]);

    const bearer = 'Bearer\tSampleLabelForVisitor01';
    const baseline = `label: ${bearer}, next stop`;
    expect(baselinePlainShapeFinder(baseline)(0)).toEqual({ start: 7, end: 7 + bearer.length });
  });
});
