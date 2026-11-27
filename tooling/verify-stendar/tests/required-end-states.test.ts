import { describe, expect, it } from 'vitest';

import { requiredEndStates } from '../src/required-end-states.js';
import { productionScenarios } from '../src/scenarios/registry.js';
import { unavailableCapabilitiesScenario } from '../src/scenarios/unavailable-capabilities.js';

describe('required end states', () => {
  it('names each scenario once', () => {
    const names = requiredEndStates.map((entry) => entry.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('names only registered scenarios, so a gate run never fails on a scenario that does not exist yet', () => {
    const registered = new Set(productionScenarios.map((scenario) => scenario.name));
    expect(
      requiredEndStates.map((entry) => entry.name).filter((name) => !registered.has(name)),
    ).toEqual([]);
  });

  it('requires each scenario only on builds and platforms where the scenario applies, so the gate can pass', () => {
    const mismatches = requiredEndStates.flatMap((entry) => {
      const scenario = productionScenarios.find((candidate) => candidate.name === entry.name);
      if (scenario === undefined) return [entry.name];
      const { build, platforms } = scenario.applicability;
      const buildsCovered = entry.builds.every((required) => build === 'any' || build === required);
      const platformsCovered = entry.platforms.every((required) =>
        platforms.some((platform) => platform === required),
      );
      return buildsCovered && platformsCovered ? [] : [entry.name];
    });
    expect(mismatches).toEqual([]);
  });

  it('requires every installed-only scenario on the installed build on each platform it supports', () => {
    const missing = productionScenarios
      .filter((scenario) => scenario.applicability.build === 'installed')
      .filter(
        (scenario) =>
          !requiredEndStates.some(
            (entry) =>
              entry.name === scenario.name &&
              entry.builds.includes('installed') &&
              scenario.applicability.platforms.every((platform) =>
                entry.platforms.some((required) => required === platform),
              ),
          ),
      )
      .map((scenario) => scenario.name);
    expect(missing).toEqual([]);
  });

  it('requires the retired setup commands scenario on the installed build', () => {
    const required = requiredEndStates.filter(
      (entry) => entry.name === unavailableCapabilitiesScenario.name,
    );
    expect(required).toHaveLength(1);
    expect(required[0]?.builds).toContain('installed');
    expect(required[0]?.platforms).toEqual(unavailableCapabilitiesScenario.applicability.platforms);
  });
});
