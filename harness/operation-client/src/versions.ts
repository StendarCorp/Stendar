import { publishedOperationReference } from '@stendar/control/contracts/assembly';
import type { OperationReference } from '@stendar/control/contracts/domain-envelopes';
import type { AnyClientOperation, AnyContract } from './operation.js';
import type { AnswerFault, VersionGap } from './result.js';

const references = new WeakMap<AnyContract, OperationReference>();

export const referenceOf = (contract: AnyContract): OperationReference => {
  const known = references.get(contract);
  if (known !== undefined) return known;
  const reference = publishedOperationReference(contract);
  references.set(contract, reference);
  return reference;
};

interface ReferenceClaim {
  readonly operationId: string;
  readonly contractVersion: number;
  readonly inputDigest: string;
  readonly outputDigest: string;
  readonly contractDigest: string;
}

const sameReference = (left: OperationReference, right: ReferenceClaim): boolean =>
  left.operationId === right.operationId &&
  left.contractVersion === right.contractVersion &&
  left.inputDigest === right.inputDigest &&
  left.outputDigest === right.outputDigest &&
  left.contractDigest === right.contractDigest;

export const versionGap = (daemonVersion: number, client: OperationReference): VersionGap => ({
  operationId: client.operationId,
  daemonVersion,
  clientVersion: client.contractVersion,
  older:
    daemonVersion === client.contractVersion
      ? 'undetermined'
      : daemonVersion < client.contractVersion
        ? 'daemon'
        : 'client',
});

export const misfitOf = (
  operation: AnyClientOperation | undefined,
  sent: Pick<ReferenceClaim, 'contractVersion' | 'contractDigest'>,
): AnswerFault | undefined => {
  if (operation === undefined) return { kind: 'operation-unknown-to-client' };
  const own = referenceOf(operation.contract);
  return sameReference(own, { ...own, ...sent })
    ? undefined
    : { kind: 'versions-differ', gap: versionGap(sent.contractVersion, own) };
};

export const mismatchOf = (operationId: string, fault: AnswerFault): string | undefined => {
  if (fault.kind === 'operation-unknown-to-client') {
    return `This program does not know ${operationId}, so it cannot read the answer. The daemon comes from another Stendar build.`;
  }
  if (fault.kind !== 'versions-differ') return undefined;
  const { daemonVersion, clientVersion, older } = fault.gap;
  return older === 'undetermined'
    ? `The daemon and this program define version ${clientVersion} of ${operationId} differently, so this program cannot read the answer. Use one Stendar build for both.`
    : `The daemon has version ${daemonVersion} of ${operationId} and this program has version ${clientVersion}, so this program cannot read the answer. Use one Stendar build for both.`;
};
