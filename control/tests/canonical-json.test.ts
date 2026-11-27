import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  SIGNED_ARTIFACT_V1_CANONICAL_VECTORS,
  canonicalJsonBytes,
  canonicalJsonSha256,
  canonicalJsonStringify,
} from '@stendar/control/contracts';

describe('signed-artifact-v1 canonical JSON', () => {
  it('reproduces every golden vector as exact UTF-8 bytes and SHA-256', () => {
    expect(SIGNED_ARTIFACT_V1_CANONICAL_VECTORS.length).toBeGreaterThan(0);
    for (const vector of SIGNED_ARTIFACT_V1_CANONICAL_VECTORS) {
      const bytes = canonicalJsonBytes(vector.payload);
      expect(canonicalJsonStringify(vector.payload), vector.name).toBe(vector.canonicalJson);
      expect(bytes.equals(Buffer.from(vector.canonicalJson, 'utf8')), vector.name).toBe(true);
      expect(canonicalJsonSha256(vector.payload), vector.name).toBe(vector.sha256);
      expect(createHash('sha256').update(bytes).digest('hex'), vector.name).toBe(vector.sha256);
    }
  });
});
