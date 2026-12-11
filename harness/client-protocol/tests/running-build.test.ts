import { describe, expect, it } from 'vitest';

import { runningBuild } from '../src/installation.js';

describe('the build these tests run from', () => {
  it('is a source tree, so a daemon or command started here keeps off the installed release', () => {
    expect(runningBuild).toBe('source');
  });
});
