import { describe, expect, it } from 'vitest';

import { baselineAssignments } from '../src/baseline-assignments.js';

describe('baseline assignments', () => {
  it('keeps leftmost capture order and the existing comment, delimiter and operator boundaries', () => {
    const lines = [
      'Authorization : \t North Hall',
      'password = [annex]; token = east',
      'token: // visitor note',
      'secret=)]}, route: west',
      'credential: )west, seed => north',
      'auth=//& secret-key=map',
      'panel_password=blue, api-private-key=shelf',
    ];
    const text = lines.join('\n');
    const found = [...baselineAssignments(text)];
    expect(found.map(({ key, start, end }) => [key, text.slice(start, end)])).toEqual([
      ['Authorization', 'North'],
      ['password', '[annex]'],
      ['token', 'east'],
      ['credential', ')west'],
      ['auth', '//'],
      ['secret-key', 'map'],
      ['api-private-key', 'shelf'],
    ]);
  });
});
