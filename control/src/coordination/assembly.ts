import { Effect } from 'effect';
import { appendAuditRecord } from '../audit/assembly.js';
import { recordAcknowledgment } from '../governance/assembly.js';
import { recoverAuthenticator } from '../identity/assembly.js';
import {
  consumeRecoveryCode,
  invalidateRecoveryCodeSet,
  replaceRecoveryCodeSet,
} from '../identity/recovery/assembly.js';
import type {
  ProductDatabaseResource,
  StorageTransactionError,
  TransactionContext,
} from '../resources/index.js';
import {
  defineCoordinatedTransition,
  type CoordinatedTransition,
  type CoordinatedTransitionInputs,
} from './index.js';

export const authenticatorRecoveryTransition = defineCoordinatedTransition({
  id: 'identity.authenticator-recovery',
  operations: [
    recoverAuthenticator,
    consumeRecoveryCode,
    recordAcknowledgment,
    appendAuditRecord,
  ] as const,
});

export const recoveryCodeSetReplacementTransition = defineCoordinatedTransition({
  id: 'identity.recovery-code-set-replacement',
  operations: [replaceRecoveryCodeSet, appendAuditRecord] as const,
});

export const recoveryCodeSetInvalidationTransition = defineCoordinatedTransition({
  id: 'identity.recovery-code-set-invalidation',
  operations: [invalidateRecoveryCodeSet, appendAuditRecord] as const,
});

type TransitionOperations<Transition> =
  Transition extends CoordinatedTransition<infer Operations> ? Operations : never;

export interface Coordinator {
  readonly execute: <
    Transition extends CoordinatedTransition<
      readonly [
        (context: TransactionContext, input: never) => void,
        (context: TransactionContext, input: never) => void,
        ...((context: TransactionContext, input: never) => void)[],
      ]
    >,
  >(
    transition: Transition,
    inputs: CoordinatedTransitionInputs<TransitionOperations<Transition>>,
  ) => Effect.Effect<void, StorageTransactionError>;
}

export const makeCoordinator = (resource: ProductDatabaseResource): Coordinator => ({
  execute: (transition, inputs) =>
    resource.write((context) =>
      Effect.sync(() => {
        if (inputs.length !== transition.operations.length) {
          throw new Error(
            `transition ${transition.id} has ${String(transition.operations.length)} operations but ${String(inputs.length)} inputs`,
          );
        }
        inputs.forEach((input, index) => {
          const operation = transition.operations[index];
          if (operation === undefined) {
            throw new Error(`transition ${transition.id} has no operation ${String(index)}`);
          }
          operation(context, input);
        });
      }),
    ),
});
