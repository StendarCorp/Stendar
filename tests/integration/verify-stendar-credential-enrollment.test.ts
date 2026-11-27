import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { baseVenueConfiguration } from '../../tooling/verify-stendar/src/financial-support.ts';
import { runVerifier } from '../../tooling/verify-stendar/src/runner.ts';
import { credentialRevocationScenario } from '../../tooling/verify-stendar/src/scenarios/credential-revocation.ts';
import { daemonAndDoctorScenario } from '../../tooling/verify-stendar/src/scenarios/daemon-and-doctor.ts';
import type { ScenarioModule, VerifierSummary } from '../../tooling/verify-stendar/src/types.ts';
import { matching } from '../matchers.js';

const REPO_ROOT = resolve(process.cwd());
const VERIFIER_TIMEOUT_MILLISECONDS = 300_000;
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const runScenarios = async (scenarios: readonly ScenarioModule[]) => {
  const evidenceRoot = mkdtempSync(join(tmpdir(), 'verify-stendar-enrollment-'));
  dirs.push(evidenceRoot);
  const result = await runVerifier({
    root: REPO_ROOT,
    scenarios,
    evidenceRoot,
    context: 'local',
    suppressMarker: true,
  });
  return result.summary;
};

const enrollmentResult = (summary: VerifierSummary) =>
  summary.scenarios
    .find((scenario) => scenario.name === credentialRevocationScenario.name)
    ?.invariants.find((invariant) => invariant.id === 'credential-enrollment');

describe('verify-stendar credential-enrollment invariant', () => {
  it(
    'fails with the reported enrollment state against a verification daemon where no human is enrolled',
    async () => {
      const summary = await runScenarios([
        {
          ...credentialRevocationScenario,
          prerequisites: [],
          daemon: { kind: 'verification-entry', venueConfiguration: baseVenueConfiguration() },
          applicability: { ...credentialRevocationScenario.applicability, build: 'workspace' },
        },
      ]);
      const invariants = summary.scenarios.find(
        (scenario) => scenario.name === credentialRevocationScenario.name,
      )?.invariants;
      expect(invariants).toEqual(
        credentialRevocationScenario.invariantIds.map((id) =>
          id === 'credential-enrollment'
            ? {
                id,
                status: 'failed',
                detail: matching.stringMatching(
                  /^identity\.enrollment\.begin reported (uninitialized|enrollment_pending)$/,
                ),
              }
            : { id, status: 'failed', detail: 'invariant was not proved' },
        ),
      );
    },
    VERIFIER_TIMEOUT_MILLISECONDS,
  );

  it(
    'passes after stendar setup enrolls the human',
    async () => {
      const summary = await runScenarios([daemonAndDoctorScenario, credentialRevocationScenario]);
      expect(enrollmentResult(summary)).toEqual({
        id: 'credential-enrollment',
        status: 'passed',
      });
    },
    VERIFIER_TIMEOUT_MILLISECONDS,
  );
});
