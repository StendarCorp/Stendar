import { describe, expect, it } from 'vitest';

import { scanElementTags } from '../src/element-tags.js';
import { structuralBoundaries } from '../src/structural-boundaries.js';

describe('element tag scanner', () => {
  it('indexes complete tags and retains start records for other tag forms in source order', () => {
    const heading = '<section>';
    const label = '<ui:label lang="en">Title</ui:label >';
    const spacer = '<br/>';
    const closing = '</section>';
    const pending = '<aside ';
    const text = heading + label + spacer + closing + pending;
    const labelStart = heading.length;
    const spacerStart = labelStart + label.length;
    const closingStart = spacerStart + spacer.length;
    const pendingStart = closingStart + closing.length;
    const section = { name: 'section', start: 0, nameEnd: '<section'.length };
    const uiLabel = {
      name: 'ui:label',
      start: labelStart,
      nameEnd: labelStart + '<ui:label'.length,
    };

    expect(scanElementTags(text, structuralBoundaries(text))).toEqual({
      openings: new Map([
        ['section', [0]],
        ['ui:label', [labelStart]],
      ]),
      closings: new Map([
        ['ui:label', [labelStart + '<ui:label lang="en">Title'.length]],
        ['section', [closingStart]],
      ]),
      starts: [
        section,
        uiLabel,
        { name: 'br', start: spacerStart, nameEnd: spacerStart + '<br'.length },
        { name: 'aside', start: pendingStart, nameEnd: pendingStart + '<aside'.length },
      ],
      completeOpenings: [
        { ...section, end: heading.length },
        { ...uiLabel, end: labelStart + '<ui:label lang="en">'.length },
      ],
    });
  });

  it('bounds text reads across complete open tags, closed tags, and start records', () => {
    const text = '<section><h2>Topics</h2><p id="one">Trees<br/> and rivers</p></section>';
    const attribute = 'id="one"';
    const attributeStart = text.indexOf(attribute);
    let reads = 0;
    let attributeReads = 0;
    const source = {
      text,
      length: text.length,
      charAt: (index: number) => {
        reads += 1;
        if (index >= attributeStart && index < attributeStart + attribute.length)
          attributeReads += 1;
        return text.charAt(index);
      },
      slice: (start: number, end?: number) => {
        const value = text.slice(start, end);
        reads += value.length;
        return value;
      },
    };
    const tags = scanElementTags(source, structuralBoundaries(source));

    expect(tags.starts.map(({ name }) => name)).toEqual(['section', 'h2', 'p', 'br']);
    expect(reads).toBeLessThanOrEqual(text.length * 5);
    expect(attributeReads).toBeLessThanOrEqual(3);
  });
});
