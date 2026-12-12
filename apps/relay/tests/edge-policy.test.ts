import { randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { relayEdgePolicy } from '../src/edge.js';

const configured = randomBytes(32).toString('base64url');

describe('the relay edge header policy', () => {
  it('accepts exactly one header with the configured value', () => {
    expect(relayEdgePolicy(configured)({ 'x-relay-edge-secret': [configured] })).toBe(true);
  });

  it('denies a mismatched value of any length, an absent header, and repeated headers', () => {
    const allows = relayEdgePolicy(configured);
    expect(allows({ 'x-relay-edge-secret': ['X'.repeat(configured.length)] })).toBe(false);
    expect(allows({ 'x-relay-edge-secret': ['short'] })).toBe(false);
    expect(allows({})).toBe(false);
    expect(allows({ 'x-relay-edge-secret': [configured, configured] })).toBe(false);
  });
});
