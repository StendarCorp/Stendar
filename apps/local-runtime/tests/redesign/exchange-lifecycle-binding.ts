import { Effect } from 'effect';
import type { ExecutionPosture } from '@stendar/control/contracts';
import type { LineagePosture } from '@stendar/control/lifecycle';
import {
  ExchangeCapabilityFactsSchema,
  type ExchangeExecutionBinding,
} from '@stendar/feature-exchange';
import type { CompositionRegistrationSnapshotEntry } from '../../src/composition/daemon.js';
import type { ExecutionBindingAssembly } from '../../src/exchange-lifecycle/assembly.js';

export const testCapabilityDigest = 'c4'.repeat(32);

export const verificationVenueSnapshotEntry: CompositionRegistrationSnapshotEntry = {
  namespace: 'binding.verification-venue',
  ownerModuleId: 'package-verification-venue',
  sourcePath: 'tooling/verification-venue/src/binding.ts',
  targetInterface: 'tooling/verification-venue/src/index.ts',
  handler: { kind: 'module', repositoryPath: 'tooling/verification-venue/src/binding.ts' },
  registeredByModuleId: 'package-verification-venue',
  capturedModuleIds: ['package-verification-venue'],
};

export const verificationLineageSnapshotEntries = (
  lineagePosture: LineagePosture | undefined,
): readonly CompositionRegistrationSnapshotEntry[] =>
  lineagePosture === 'verification_fixture' ? [verificationVenueSnapshotEntry] : [];

const capabilityFacts = ExchangeCapabilityFactsSchema.parse({
  idempotency: { kind: 'correlation_binding', windowMilliseconds: 60_000 },
  lookup: 'conclusive',
  ordering: 'source_sequence',
  recoveryStrength: 'conclusive_lookup',
  orderTypes: ['limit', 'market'],
  sides: ['buy', 'sell'],
  timeInForce: ['good_til_cancelled', 'immediate_or_cancel'],
  feeSchedule: { kind: 'per_fill_flat', feeAsset: 'USD', amountPerFill: '0.01' },
  maximumFillsPerOrder: 10,
});

const unused = (method: string) =>
  Effect.die(new Error(`the composition test binding does not serve ${method}`));

export const testExecutionBinding = (input: {
  readonly bindingId: string;
  readonly executionPosture: ExecutionPosture;
}): ExchangeExecutionBinding => ({
  bindingId: input.bindingId,
  revision: 3,
  capabilityFacts,
  capabilityDigest: testCapabilityDigest,
  executionPosture: input.executionPosture,
  quote: () => unused('quote'),
  observe: () => unused('observe'),
  submit: () => unused('submit'),
  lookup: () => unused('lookup'),
  cancel: () => unused('cancel'),
});

export interface ExecutionBindingCalls {
  readonly acquired: string[];
  closed: number;
}

export const recordingExecutionBindingAssembly = (input: {
  readonly bindingId: string;
  readonly executionPosture: ExecutionPosture;
  readonly configurationDigest?: string | null;
  readonly acquiredBinding?: {
    readonly bindingId: string;
    readonly executionPosture: ExecutionPosture;
  };
  readonly acquireFailure?: unknown;
  readonly onAcquire?: (stateDirectory: string) => void;
  readonly onClose?: () => Effect.Effect<void>;
}): { readonly assembly: ExecutionBindingAssembly; readonly calls: ExecutionBindingCalls } => {
  const calls: ExecutionBindingCalls = { acquired: [], closed: 0 };
  const assembly: ExecutionBindingAssembly = {
    effectType: 'exchange',
    bindingId: input.bindingId,
    executionPosture: input.executionPosture,
    configurationDigest: input.configurationDigest ?? null,
    acquire: ({ stateDirectory }) =>
      Effect.suspend(() => {
        calls.acquired.push(stateDirectory);
        input.onAcquire?.(stateDirectory);
        if (input.acquireFailure !== undefined) return Effect.fail(input.acquireFailure);
        return Effect.succeed({
          binding: testExecutionBinding(
            input.acquiredBinding ?? {
              bindingId: input.bindingId,
              executionPosture: input.executionPosture,
            },
          ),
          close: () =>
            Effect.sync(() => {
              calls.closed += 1;
            }).pipe(Effect.andThen(input.onClose?.() ?? Effect.void)),
        });
      }),
  };
  return { assembly, calls };
};
