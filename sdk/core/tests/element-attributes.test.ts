import { describe, expect, it } from 'vitest';

import { scanAttributePrefix, scanUnquotedAttributeEnd } from '../src/element-attributes.js';

describe('element attribute scanner', () => {
  it('preserves attribute names and value boundaries with Unicode spacing', () => {
    const prefix = '\u{e0001} data-id\u200e=\t';
    const value = 'read=guide';
    const text = `entry${prefix}${value}/> page`;
    const valueStart = 'entry'.length + prefix.length;

    expect(scanAttributePrefix(text, 'entry'.length)).toEqual({
      assignedName: 'data-id',
      end: valueStart,
    });
    expect(scanUnquotedAttributeEnd(text, valueStart)).toBe(valueStart + value.length);
    expect(scanAttributePrefix(text, valueStart + value.length)).toEqual({
      assignedName: undefined,
      end: valueStart + value.length,
    });
  });

  it('bounds reads while visiting successive attribute prefixes and values', () => {
    const text = 'title=Guide path=docs/intro hidden aria-label=Start/>';
    let reads = 0;
    const source = {
      length: text.length,
      charAt: (index: number) => {
        reads += 1;
        return text.charAt(index);
      },
      codePointAt: (index: number) => {
        reads += 1;
        return text.codePointAt(index);
      },
      slice: (start: number, end: number) => {
        const value = text.slice(start, end);
        reads += value.length;
        return value;
      },
    };
    const names: string[] = [];
    let index = 0;
    for (let prefix = scanAttributePrefix(source, index); prefix.end > index; ) {
      index = prefix.end;
      if (prefix.assignedName !== undefined) {
        names.push(prefix.assignedName);
        index = scanUnquotedAttributeEnd(source, index);
      }
      prefix = scanAttributePrefix(source, index);
    }

    expect(names).toEqual(['title', 'path', 'aria-label']);
    expect(index).toBe(text.length - 2);
    expect(reads).toBeLessThanOrEqual(text.length * 5);
  });
});
