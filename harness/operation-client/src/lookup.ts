import { ClientProtocolError } from '@stendar/client-protocol';
import type { ClientProtocolClient } from '@stendar/client-wire';
import {
  OperationLifecycleSchema,
  OperationStateEffectSchema,
  recoversByIdempotencyKey,
} from '@stendar/control/contracts';
import {
  OperationIdSchema,
  type OperationReference,
} from '@stendar/control/contracts/domain-envelopes';
import { z } from 'zod';
import type { DescribedOperation, Effect } from './descriptions.js';
import type { AnyClientOperation } from './operation.js';
import type { NotSentBecause, StoppedBeforeSend } from './result.js';
import { referenceOf, versionGap } from './versions.js';

export type Lookup =
  | {
      readonly kind: 'found';
      readonly requestId: string;
      readonly described: DescribedOperation;
    }
  | { readonly kind: 'stopped'; readonly result: StoppedBeforeSend };

const DescribedEffectSchema = z.object({ stateEffect: OperationStateEffectSchema }).loose();

const describedEffect = (artifact: unknown): Effect => {
  const described = DescribedEffectSchema.safeParse(artifact);
  return described.success && described.data.stateEffect.kind === 'read' ? 'read' : 'change';
};

const DescribedRecoverySchema = z
  .object({
    lifecycle: z.object({ recovery: OperationLifecycleSchema.shape.recovery }).loose(),
  })
  .loose();

const describedRecovery = (artifact: unknown): DescribedOperation['recovery'] => {
  const described = DescribedRecoverySchema.safeParse(artifact);
  if (!described.success) return 'unreadable';
  return recoversByIdempotencyKey(described.data.lifecycle) ? 'by-key' : 'none';
};

export const notSent = (
  operationId: string,
  requestId: string,
  because: NotSentBecause,
): { readonly kind: 'stopped'; readonly result: StoppedBeforeSend } => ({
  kind: 'stopped',
  result: { kind: 'not-sent', operationId, requestId, because },
});

export const lookUp = async (
  describe: (requestId: string) => ClientProtocolClient,
  operationId: string,
  requestId: string,
): Promise<Lookup> => {
  try {
    const described = await describe(requestId).describe(OperationIdSchema.parse(operationId));
    if (described.kind === 'operation-unavailable') {
      return { kind: 'stopped', result: { kind: 'unavailable', operationId, requestId } };
    }
    const { contract, availability, restoringUnit, blocker, artifact } = described;
    if (contract.operationId !== operationId) {
      throw new ClientProtocolError({
        status: 200,
        code: 'MALFORMED_RESPONSE',
        message: `the daemon described ${contract.operationId} instead of ${operationId}`,
      });
    }
    return {
      kind: 'found',
      requestId,
      described: {
        reference: contract,
        effect: describedEffect(artifact),
        recovery: describedRecovery(artifact),
        ...(availability === 'unavailable' ? { blocked: { restoringUnit, blocker } } : {}),
      },
    };
  } catch (cause) {
    return notSent(operationId, requestId, { kind: 'lookup-failed', cause });
  }
};

export type Clearance =
  | { readonly kind: 'stopped'; readonly result: StoppedBeforeSend }
  | { readonly kind: 'cleared'; readonly reference: OperationReference };

export const clear = (
  operationId: string,
  effect: Effect,
  operation: AnyClientOperation | undefined,
  found: Lookup,
): Clearance => {
  if (found.kind === 'stopped') {
    return operation?.alwaysSent === true
      ? { kind: 'cleared', reference: referenceOf(operation.contract) }
      : found;
  }
  const { described, requestId } = found;
  const { reference, blocked } = described;
  if (blocked !== undefined && operation?.alwaysSent !== true) {
    return {
      kind: 'stopped',
      result: { kind: 'unavailable', operationId, requestId, described: blocked },
    };
  }
  return effect === 'read' && described.effect === 'change' && operation !== undefined
    ? notSent(operationId, requestId, {
        kind: 'versions-differ',
        gap: versionGap(reference.contractVersion, referenceOf(operation.contract)),
      })
    : { kind: 'cleared', reference };
};
