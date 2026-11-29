import { Schema } from 'effect';

export interface MutationSlice {
  readonly mutate: readonly [string, ...string[]];
  readonly tests: readonly [string, ...string[]];
  readonly excludedTests: readonly string[];
  readonly sourcePackages: readonly string[];
  readonly dryRunMinutes: number;
}

const secretInput = 'interfaces/cli/src/integration/secret-input.ts';

const cliSlice = (mutate: MutationSlice['mutate']): MutationSlice => ({
  mutate,
  tests: ['interfaces/cli/tests/*.test.ts'],
  excludedTests: [
    'interfaces/cli/tests/acceptance-proof.test.ts',
    'interfaces/cli/tests/consent-prompt-guard.test.ts',
    'interfaces/cli/tests/held-process-lock.test.ts',
    'interfaces/cli/tests/outcome-unknown-type-contract.test.ts',
    'interfaces/cli/tests/proposal-approval-proof.test.ts',
    'interfaces/cli/tests/real-terminal-proofs.test.ts',
    'interfaces/cli/tests/terms-text-types.test.ts',
  ],
  sourcePackages: [],
  dryRunMinutes: 60,
});

export const mutationSlices = {
  kernel: {
    mutate: [
      'control/src/authority/policy/index.ts',
      'control/src/authority/reservations/index.ts',
      'control/src/authority/reservations/assembly.ts',
      'control/src/authority/capability-controls/index.ts',
    ],
    tests: [
      'control/tests/authority-policy-evaluator.test.ts',
      'control/tests/authority-capability-controls.test.ts',
      'control/tests/authority-policy-properties.test.ts',
      'control/tests/authority-reservation-properties.test.ts',
      'apps/local-runtime/tests/redesign/authority-reservations.test.ts',
      'apps/local-runtime/tests/redesign/authority-capability-controls.test.ts',
      'apps/local-runtime/tests/redesign/authority-financial-operations.test.ts',
      'apps/local-runtime/tests/redesign/authority-standing-authorizations.test.ts',
      'apps/local-runtime/tests/redesign/control-change-capability-controls.test.ts',
      'apps/local-runtime/tests/redesign/coordination-*.test.ts',
    ],
    excludedTests: [],
    sourcePackages: ['control'],
    dryRunMinutes: 5,
  },
  'cli-consent-views': cliSlice([
    'interfaces/cli/src/integration/consent-prompt.ts',
    'interfaces/cli/src/integration/curated-request-terms.ts',
    'interfaces/cli/src/integration/proposal-terms.ts',
    'interfaces/cli/src/integration/terminal-terms.ts',
    'interfaces/cli/src/integration/terms-confirmation.ts',
  ]),
  'cli-secret-input-1': cliSlice([`${secretInput}:1-339`]),
  'cli-secret-input-2': cliSlice([`${secretInput}:340-536`]),
  'cli-secret-input-3': cliSlice([`${secretInput}:537-674`]),
  'cli-secret-input-4': cliSlice([`${secretInput}:675-99999`]),
  listener: {
    mutate: ['apps/local-runtime/src/adapters/client-protocol-listener.ts'],
    tests: ['apps/local-runtime/tests/redesign/client-protocol-listener*.test.ts'],
    excludedTests: [],
    sourcePackages: [],
    dryRunMinutes: 5,
  },
  'exchange-evidence': {
    mutate: ['features/exchange/src/binding.ts', 'features/exchange/src/interpretation.ts'],
    tests: ['features/exchange/tests/*.test.ts'],
    excludedTests: ['features/exchange/tests/contract-entrypoints.test.ts'],
    sourcePackages: ['control', 'features/exchange'],
    dryRunMinutes: 5,
  },
} as const satisfies Record<string, MutationSlice>;

export const sliceSetting = 'STENDAR_MUTATION_SLICE';

const SliceNameSchema = Schema.Literals(
  Object.keys(mutationSlices) as [keyof typeof mutationSlices, ...(keyof typeof mutationSlices)[]],
);

export const selectedMutationSlice = (): {
  readonly name: keyof typeof mutationSlices;
  readonly slice: MutationSlice;
} => {
  const setting = process.env[sliceSetting];
  if (!Schema.is(SliceNameSchema)(setting)) {
    throw new Error(
      `${sliceSetting} must name a mutation slice: ${Object.keys(mutationSlices).join(', ')}`,
    );
  }
  return { name: setting, slice: mutationSlices[setting] };
};
