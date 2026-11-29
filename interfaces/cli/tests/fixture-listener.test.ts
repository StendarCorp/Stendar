import { describe, expect, it } from 'vitest';
import { OperationReferenceSchema } from '@stendar/control/contracts/domain-envelopes';
import { publishedOperation } from '../../../apps/local-runtime/tests/fixtures/redesign/published-operations.js';
import { describedAsPublished, digest, principal } from './owned-human-harness.js';

const recordingRefusals = () => {
  const refusals: string[] = [];
  return {
    refusals,
    refuse: (refusal: string): never => {
      refusals.push(refusal);
      throw new Error(refusal);
    },
  };
};

const unpublished = {
  contract: OperationReferenceSchema.parse({
    revision: 'operation-reference.v1',
    kind: 'operation-reference',
    operationId: 'fixture.account.read',
    contractVersion: 1,
    inputDigest: digest,
    outputDigest: digest,
    contractDigest: digest,
  }),
  artifact: { name: 'fixture', stateEffect: { kind: 'read' } },
};

describe('the CLI fixture listener describe guard', () => {
  it('refuses a published operation described with a hand-written artifact', () => {
    const { refusals, refuse } = recordingRefusals();
    const guarded = describedAsPublished(
      () => ({
        contract: publishedOperation('authority.policy.read').contract,
        artifact: { name: 'authority.policy.read', stateEffect: { kind: 'mutation' } },
      }),
      refuse,
    );

    expect(() => guarded('authority.policy.read', principal)).toThrow();
    expect(refusals).toEqual([
      'the fixture listener describes the published operation authority.policy.read with a hand-written answer; describe it with publishedOperation',
    ]);
  });

  it('refuses a published operation answered with the description of another operation', () => {
    const { refusals, refuse } = recordingRefusals();
    const guarded = describedAsPublished(() => unpublished, refuse);

    expect(() => guarded('identity.credential.revoke', principal)).toThrow();
    expect(refusals).toHaveLength(1);
  });

  it('passes the published answer for a published operation and any answer for an unpublished one', () => {
    const { refusals, refuse } = recordingRefusals();
    const published = publishedOperation('authority.policy.read');
    const guarded = describedAsPublished(
      (operationId) => (operationId === 'authority.policy.read' ? published : unpublished),
      refuse,
    );

    expect(guarded('authority.policy.read', principal)).toEqual(published);
    expect(guarded('fixture.account.read', principal)).toEqual(unpublished);
    expect(refusals).toEqual([]);
  });
});
