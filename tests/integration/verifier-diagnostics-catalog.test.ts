import { describe, expect, it } from 'vitest';

import { loadVerifierCatalog } from '../../scripts/ci/verification-diagnostics.ts';
import { productionScenarios } from '../../tooling/verify-stendar/src/scenarios/registry.js';

describe('CI verifier catalog against the built scenario registry', () => {
  it('reads the invariant IDs of every production scenario, including ones named by a const array', async () => {
    const catalog = await loadVerifierCatalog();

    expect(catalog).toEqual(
      new Map(
        productionScenarios.map((scenario) => [scenario.name, new Set(scenario.invariantIds)]),
      ),
    );
  });
});
