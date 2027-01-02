import {
  ClientProtocolError,
  ClientProtocolTransportNotSent,
  ClientProtocolTransportUncertain,
  WaitRequestSchema,
} from '@stendar/client-protocol';
import { publishedOperationReference } from '@stendar/control/contracts/assembly';
import { OperationReferenceSchema } from '@stendar/control/contracts/domain-envelopes';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { invokeByName, queryByName } from '../src/by-name.js';
import {
  isAnswered,
  mismatchOf,
  openOperationClient,
  type OperationClient,
  OperationDescriptions,
} from '../src/index.js';
import type { AnyClientOperation } from '../src/operation.js';
import { operations } from '../src/operations/index.js';
import {
  answers,
  answersAnotherRequest,
  describes,
  fails,
  failsDisclosure,
  rejects,
  world,
  type Respond,
  type World,
} from './support/daemon.js';

const requestId = `cer_${'a'.repeat(32)}`;
const anotherId = `cer_${'b'.repeat(32)}`;
const revoked = {
  kind: 'revoked',
  credentialId: `ncr_${'a'.repeat(32)}`,
  revocationVersion: 2,
};
const credential = { credentialId: revoked.credentialId };
const stopped = {
  kind: 'stopped',
  restrictionId: `emr_${'a'.repeat(32)}`,
  scopeKey: 'global',
  cancelledActionIds: [],
  coversUnlistedActions: false,
  replayed: false,
};
const everything = { scope: { kind: 'global' } } as const;

const claimedFor = (id: string) => ({
  kind: 'accepted',
  record: {
    revision: 'durable-record-reference.v1',
    kind: 'durable-record-reference',
    recordType: 'connection-enrollment-request',
    recordId: id,
  },
  version: { revision: 'record-version.v1', kind: 'record-version', value: 2 },
  claim: {
    claimId: `ccl_${'a'.repeat(32)}`,
    requestId: id,
    state: 'active',
    expiresAt: '2026-12-24T01:00:00.000Z',
  },
  replayed: false,
});

const queryFor = ({ contract }: AnyClientOperation) => {
  const { operationId, contractVersion, contractDigest } = publishedOperationReference(contract);
  return { queryKind: operationId, contractVersion, contractDigest };
};

const policyAt = (revision: number) => ({
  kind: 'policy',
  revision,
  active: true,
  document: { defaultDecision: 'approval_required', rules: [] },
});

const otherDigest = OperationReferenceSchema.shape.contractDigest.parse('f'.repeat(64));

const lost = new ClientProtocolTransportUncertain({
  reason: 'reset',
  cause: new Error('the connection closed'),
});

const afterTheHandler: readonly (readonly [string, Respond, string])[] = [
  ['an answer that breaks the contract', answers({ kind: 'accepted' }), 'breaks-contract'],
  ['garbage', answers('garbage'), 'breaks-contract'],
  [
    'a valid answer about another subject',
    answers(claimedFor(anotherId)),
    'answers-something-else',
  ],
  [
    'the right answer to another request',
    answersAnotherRequest(claimedFor(requestId)),
    'answers-another-request',
  ],
  [
    'a refusal meant for another request',
    () =>
      rejects('INPUT_INVALID')({
        route: 'invoke',
        requestId: 'request-of-someone-else',
        input: {},
      }),
    'answers-another-request',
  ],
  ['an output the daemon withheld', rejects('OUTPUT_INVALID'), 'withheld'],
  ['an output too large to send', rejects('OUTPUT_TOO_LARGE'), 'withheld'],
  [
    'a rejection with a code this version does not know',
    rejects('A_CODE_OF_A_NEWER_DAEMON'),
    'withheld',
  ],
  ['a failed disclosure', failsDisclosure, 'withheld'],
  ['a lost connection', fails(lost), 'lost'],
  ['a response that is not one', () => ({ kind: 'nonsense' }), 'lost'],
];

describe('a change', () => {
  it('releases a checked answer', async () => {
    const { client, sent, flights } = world({ respond: answers(claimedFor(requestId)) });

    const result = await client.change(operations.connections.claimRequest, { requestId });

    expect(result).toMatchObject({
      kind: 'succeeded',
      requestId: sent[0]?.requestId,
      answer: { output: claimedFor(requestId), requestId: sent[0]?.requestId },
    });
    expect(result.kind === 'succeeded' && isAnswered(result.answer)).toBe(true);
    expect(flights.map(({ outcome }) => outcome)).toEqual(['succeeded']);
  });

  it('puts one durable identity in the input, the envelope and the signed message', async () => {
    const { client, sent, signed } = world({ respond: answers(claimedFor(requestId)) });

    await client.change(operations.connections.claimRequest, { requestId });

    const [claim] = sent;
    expect(claim?.input).toEqual({
      requestId,
      idempotencyKey: claim?.idempotencyKey,
      callerRequestId: claim?.requestId,
    });
    expect(claim?.idempotencyKey).toMatch(/^connections\.enrollment-request\.claim-[0-9a-f]{32}$/u);
    expect(signed.at(-1)).toMatchObject({
      method: 'connections.enrollment-request.claim',
      requestId: claim?.requestId,
      body: { requestId: claim?.requestId, idempotencyKey: claim?.idempotencyKey },
    });
  });

  it('uses the identity its caller chose', async () => {
    const { client, sent } = world({ respond: answers(claimedFor(requestId)) });

    await client.change(
      operations.connections.claimRequest,
      { requestId },
      { requestId: 'mine', idempotencyKey: 'my-key' },
    );

    expect(sent).toMatchObject([{ requestId: 'mine', idempotencyKey: 'my-key' }]);
  });

  it('leaves an operation without a durable identity unkeyed', async () => {
    const { client, sent } = world({ respond: answers(revoked) });

    await client.change(operations.identity.revokeCredential, credential);

    expect(sent).toMatchObject([{ input: credential }]);
    expect(sent[0]).not.toHaveProperty('idempotencyKey');
  });

  it.each(afterTheHandler)('stays unknown after %s', async (_name, respond, fault) => {
    const { client, sent, flights } = world({ respond });

    const result = await client.change(operations.connections.claimRequest, { requestId });
    const repeated = await client.change(operations.connections.claimRequest, { requestId });

    expect(result).toMatchObject({
      kind: 'outcome-unknown',
      operationId: 'connections.enrollment-request.claim',
      requestId: sent[0]?.requestId,
      idempotencyKey: sent[0]?.idempotencyKey,
      recoverable: true,
      fault: { kind: fault },
    });
    expect(repeated).toEqual(result);
    expect(sent).toHaveLength(1);
    expect(flights.map(({ outcome }) => outcome)).toEqual(['outcome-unknown']);
  });

  it.each([
    ['agrees', true, 'succeeded', undefined],
    ['does not', false, 'outcome-unknown', 'answers-something-else'],
  ] as const)(
    'counts as made when what its caller knows %s with the answer: %s',
    async (_name, agrees, kind, fault) => {
      const { client, sent } = world({ respond: answers(claimedFor(requestId)) });

      const result = await client.change(
        operations.connections.claimRequest,
        { requestId },
        { agrees: () => agrees },
      );

      expect(result.kind).toBe(kind);
      expect(result.kind === 'outcome-unknown' ? result.fault.kind : undefined).toBe(fault);
      expect(sent).toHaveLength(1);
    },
  );

  it('is sent once when the same change is asked twice at the same moment', async () => {
    const { client, sent } = world({ respond: answers(claimedFor(requestId)) });

    const results = await Promise.all([
      client.change(operations.connections.claimRequest, { requestId }),
      client.change(operations.connections.claimRequest, { requestId }),
    ]);

    expect(sent).toHaveLength(1);
    expect(results.map(({ kind }) => kind)).toEqual(['succeeded', 'succeeded']);
  });

  it('is sent once when it is asked again after it succeeded', async () => {
    const { client, sent } = world({ respond: answers(revoked) });

    await client.change(operations.identity.revokeCredential, credential);
    await client.change(operations.identity.revokeCredential, credential);

    expect(sent).toHaveLength(1);
  });

  it('is sent again for another subject, another chosen key or another command', async () => {
    const { client, open, sent } = world({
      respond: (claim) =>
        answers(
          claimedFor(z.object({ requestId: z.string() }).loose().parse(claim.input).requestId),
        )(claim),
    });
    const { claimRequest } = operations.connections;

    await client.change(claimRequest, { requestId });
    await client.change(claimRequest, { requestId: anotherId });
    await client.change(claimRequest, { requestId }, { idempotencyKey: 'second-try' });
    await open().change(claimRequest, { requestId });

    expect(new Set(sent.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(4);
  });

  it.each([
    [
      'was never sent',
      fails(new ClientProtocolTransportNotSent({ reason: 'connect', cause: new Error('refused') })),
      'not-sent',
    ],
    ['was refused before the handler', rejects('MISSING_SCOPE'), 'rejected'],
    [
      'was denied by the protocol',
      fails(
        new ClientProtocolError({
          status: 401,
          code: 'AUTHENTICATION_REJECTED',
          message: 'no',
          origin: 'daemon',
        }),
      ),
      'denied',
    ],
    ['was refused by the operation', answers({ kind: 'rejected', reason: 'missing' }), 'refused'],
  ] as const)('can go again when it %s', async (_name, first, kind) => {
    const respond = [first, answers(revoked)];
    const { client, sent } = world({
      respond: (change) => (respond.shift() ?? answers('spent'))(change),
    });

    const before = await client.change(operations.identity.revokeCredential, credential);
    const after = await client.change(operations.identity.revokeCredential, credential);

    expect(before.kind).toBe(kind);
    expect(after.kind).toBe('succeeded');
    expect(sent).toHaveLength(2);
  });

  it('is not sent when the lookup fails', async () => {
    const { client, sent, flights } = world({
      described: () => Promise.reject(lost),
      respond: answers(revoked),
    });

    const result = await client.change(operations.identity.revokeCredential, credential);

    expect(result).toMatchObject({ kind: 'not-sent', because: { kind: 'lookup-failed' } });
    expect(sent).toEqual([]);
    expect(flights).toEqual([]);
  });

  it('is not sent when the daemon describes another operation', async () => {
    const { client, sent } = world({
      described: () => describes()('identity.principals.list'),
      respond: answers(revoked),
    });

    const result = await client.change(operations.identity.revokeCredential, credential);

    expect(result).toMatchObject({ kind: 'not-sent', because: { kind: 'lookup-failed' } });
    expect(sent).toEqual([]);
  });

  it('is not sent when the daemon says the operation is unavailable', async () => {
    const { client, sent } = world({
      described: (operationId) => ({
        ...describes()(operationId),
        availability: 'unavailable',
        restoringUnit: 'M4',
      }),
      respond: answers(revoked),
    });

    const result = await client.change(operations.identity.revokeCredential, credential);

    expect(result).toMatchObject({ kind: 'unavailable', described: { restoringUnit: 'M4' } });
    expect(sent).toEqual([]);
  });
});

describe('a daemon of another version', () => {
  const described = describes({ contractVersion: 99, contractDigest: otherDigest });
  const mismatch = {
    kind: 'versions-differ',
    gap: { daemonVersion: 99, clientVersion: 1, older: 'client' },
  };

  it.each([
    [describes({ contractVersion: 99 }), 99],
    [describes({ inputDigest: otherDigest }), 1],
    [describes({ outputDigest: otherDigest }), 1],
    [describes({ contractDigest: otherDigest }), 1],
  ] as const)('gets a change once under its own reference: %#', async (differing, version) => {
    const { client, sent } = world({ described: differing, respond: answers(revoked) });

    const result = await client.change(operations.identity.revokeCredential, credential);

    expect(result).toMatchObject({ kind: 'succeeded', answer: { output: revoked } });
    expect(sent).toMatchObject([{ reference: { contractVersion: version } }]);
  });

  it.each([
    ['another shape', { ...revoked, surprise: true }, 'breaks-contract'],
    [
      'another subject',
      { ...revoked, credentialId: `ncr_${'b'.repeat(32)}` },
      'answers-something-else',
    ],
    ['an unknown result kind', { kind: 'revoked_later' }, 'breaks-contract'],
  ])('leaves a change unknown after %s and names both versions', async (_name, output, fault) => {
    const { client, sent } = world({ described, respond: answers(output) });

    expect(await client.change(operations.identity.revokeCredential, credential)).toMatchObject({
      kind: 'outcome-unknown',
      fault: { kind: fault },
      mismatch,
    });
    expect(sent).toHaveLength(1);
  });

  it.each(afterTheHandler)(
    'leaves a change unknown after %s, and keeps what happened, the request and both versions',
    async (_name, respond, fault) => {
      const { client, sent } = world({ described, respond });

      const result = await client.change(operations.connections.claimRequest, { requestId });

      expect(result).toMatchObject({
        kind: 'outcome-unknown',
        requestId: sent[0]?.requestId,
        idempotencyKey: sent[0]?.idempotencyKey,
        fault: { kind: fault },
        mismatch,
      });
      expect(sent).toHaveLength(1);
    },
  );

  it.each([
    ['garbage', answers('garbage'), 'breaks-contract'],
    ['an answer to another request', answersAnotherRequest(policyAt(3)), 'answers-another-request'],
    ['an answer about another subject', answers(policyAt(4)), 'answers-something-else'],
    ['a response that is not one', () => ({ kind: 'nonsense' }), 'lost'],
  ] as const)('leaves a read unreadable after %s the same way', async (_name, respond, fault) => {
    const { client, sent } = world({ described, respond });

    expect(await client.read(operations.settings.readPolicy, { revision: 3 })).toMatchObject({
      kind: 'unreadable',
      requestId: sent[0]?.requestId,
      fault: { kind: fault },
      mismatch,
    });
  });

  it('does not say which side is older when only the digests differ', async () => {
    const { client } = world({
      described: describes({ contractDigest: otherDigest }),
      respond: answers('garbage'),
    });

    expect(await client.change(operations.identity.revokeCredential, credential)).toMatchObject({
      kind: 'outcome-unknown',
      mismatch: { kind: 'versions-differ', gap: { older: 'undetermined' } },
    });
  });

  it('refuses a change it cannot read, and that stays a refusal', async () => {
    const { client } = world({ described, respond: rejects('INPUT_INVALID') });

    expect(await client.change(operations.identity.revokeCredential, credential)).toMatchObject({
      kind: 'rejected',
      rejection: { code: 'INPUT_INVALID' },
    });
  });
});

describe('an emergency stop', () => {
  it('counts only for the scope that was asked', async () => {
    const { client } = world({ respond: answers({ ...stopped, scopeKey: 'connector:other' }) });

    expect(await client.change(operations.emergency.stop, everything)).toMatchObject({
      kind: 'outcome-unknown',
      recoverable: false,
      fault: { kind: 'answers-something-else' },
    });
  });

  it('is sent even when the lookup fails', async () => {
    const { client, sent } = world({
      described: () => ({ kind: 'operation-described', surprise: true }),
      respond: answers(stopped),
    });

    expect((await client.change(operations.emergency.stop, everything)).kind).toBe('succeeded');
    expect(sent).toHaveLength(1);
  });

  it('is sent even when the lookup says that it is unavailable', async () => {
    const { client, sent } = world({
      described: () => ({ kind: 'operation-unavailable' }),
      respond: answers(stopped),
    });

    expect((await client.change(operations.emergency.stop, everything)).kind).toBe('succeeded');
    expect(sent).toHaveLength(1);
  });

  it('is sent even when its caller fails to record it', async () => {
    const { client, sent } = world({
      respond: answers(stopped),
      ports: {
        sending: () => {
          throw new Error('the disk is full');
        },
      },
    });

    expect((await client.change(operations.emergency.stop, everything)).kind).toBe('succeeded');
    expect(sent).toHaveLength(1);
  });

  it('is sent under the reference its caller named', async () => {
    const { client, sent } = world({
      described: () => ({ kind: 'operation-described', surprise: true }),
      respond: answers({ ...stopped, surprise: true }),
    });
    const reference = publishedOperationReference(operations.emergency.stop.contract);

    expect(
      await invokeByName(client, { ...reference, contractVersion: 99 }, everything),
    ).toMatchObject({ kind: 'outcome-unknown', mismatch: { kind: 'versions-differ' } });
    expect(sent).toHaveLength(1);
  });

  it('is sent every time it is asked', async () => {
    const { client, sent } = world({ respond: answers(stopped) });

    await client.change(operations.emergency.stop, everything);
    await client.change(operations.emergency.stop, everything);

    expect(new Set(sent.map(({ idempotencyKey }) => idempotencyKey)).size).toBe(2);
  });

  it('is the only operation that is always sent', async () => {
    const { clientOperations } = await import('../src/operations/index.js');

    expect(
      clientOperations
        .filter(({ alwaysSent }) => alwaysSent)
        .map(({ contract }) => contract.operationId),
    ).toEqual(['authority.emergency.stop']);
  });
});

describe('a read', () => {
  const principals = { kind: 'principals', principals: [] };

  it('releases a checked answer and never counts as a change', async () => {
    const { client, flights } = world({ respond: answers(principals) });

    expect(await client.read(operations.identity.listPrincipals, {})).toMatchObject({
      kind: 'succeeded',
      answer: { output: principals },
    });
    expect(flights).toEqual([]);
  });

  it('is asked again every time', async () => {
    const { client, sent } = world({ respond: answers(principals) });

    await client.read(operations.identity.listPrincipals, {});
    await client.read(operations.identity.listPrincipals, {});

    expect(sent).toHaveLength(2);
  });

  it.each([
    ['garbage', answers('garbage'), 'unreadable'],
    ['an answer to another request', answersAnotherRequest(principals), 'unreadable'],
    ['a lost answer', fails(lost), 'unreadable'],
    ['an output the daemon withheld', rejects('OUTPUT_INVALID'), 'rejected'],
    [
      'a rejection with a code this version does not know',
      rejects('A_CODE_OF_A_NEWER_DAEMON'),
      'rejected',
    ],
    ['a failed disclosure', failsDisclosure, 'rejected'],
  ] as const)('is not released after %s', async (_name, respond, kind) => {
    const { client } = world({ respond });

    expect((await client.read(operations.identity.listPrincipals, {})).kind).toBe(kind);
  });

  it('is unreadable when a daemon of another version answers in another shape', async () => {
    const { client, sent } = world({
      described: describes({ contractVersion: 99 }),
      respond: answers({ ...principals, surprise: true }),
    });

    expect(await client.read(operations.identity.listPrincipals, {})).toMatchObject({
      kind: 'unreadable',
      mismatch: { kind: 'versions-differ' },
    });
    expect(sent).toHaveLength(1);
  });

  it('is not sent to a daemon for which it became a change', async () => {
    const { client, sent } = world({
      described: describes({ contractVersion: 99 }, { stateEffect: { kind: 'mutation' } }),
      respond: answers(principals),
    });

    expect(await client.read(operations.identity.listPrincipals, {})).toMatchObject({
      kind: 'not-sent',
      because: { kind: 'versions-differ' },
    });
    expect(sent).toEqual([]);
  });
});

describe('two changes with the same input', () => {
  it('are told apart by their operation', async () => {
    const { client, sent } = world({ respond: answers('garbage') });
    const channel = { channelId: `chn_${'a'.repeat(32)}` };

    await client.change(operations.messaging.cancel, channel);
    await client.change(operations.messaging.disconnect, channel);

    expect(sent).toHaveLength(2);
  });
});

describe('the ports', () => {
  const failure = new Error('the port failed');
  const throws = () => {
    throw failure;
  };

  it('cannot make a sent change go out again', async () => {
    const { client, sent } = world({
      respond: answers(revoked),
      ports: { sending: (_change, outcome) => void outcome.then(throws).catch(() => undefined) },
    });

    const first = await client.change(operations.identity.revokeCredential, credential);
    const second = await client.change(operations.identity.revokeCredential, credential);

    expect([first.kind, second.kind, sent.length]).toEqual(['succeeded', 'succeeded', 1]);
  });

  it('stop a change before it leaves when one of them fails', async () => {
    const { client, sent } = world({ respond: answers(revoked), ports: { sending: throws } });

    expect(await client.change(operations.identity.revokeCredential, credential)).toMatchObject({
      kind: 'not-sent',
      because: { kind: 'preparation-failed', cause: failure },
    });
    expect(sent).toEqual([]);
  });

  it('report a request that could not be signed as not sent', async () => {
    const { client } = world({ respond: answers(revoked), ports: { wireFor: throws } });

    const results = [
      await client.change(operations.identity.revokeCredential, credential),
      await client.read(operations.identity.listPrincipals, {}),
      await queryByName(client, { ...queryFor(operations.connections.read), arguments: {} }),
    ];

    expect(results.map(({ kind }) => kind)).toEqual(['not-sent', 'not-sent', 'not-sent']);
  });
});

describe('the description cache', () => {
  const principals = answers({ kind: 'principals', principals: [] });
  const listPrincipals = async (client: OperationClient) => {
    await client.capabilities();
    await client.read(operations.identity.listPrincipals, {});
  };

  it('saves the second lookup of an operation for the next command', async () => {
    const { open, looked, sent } = world({
      respond: principals,
      ports: { descriptions: new OperationDescriptions() },
    });

    await listPrincipals(open());
    await listPrincipals(open());

    expect([looked.length, sent.length]).toEqual([1, 2]);
  });

  it('looks every operation up again when the daemon publishes another catalog', async () => {
    let revision = 1;
    const { open, looked } = world({
      respond: principals,
      catalogRevision: () => `catalog_${revision}`,
      ports: { descriptions: new OperationDescriptions() },
    });

    await listPrincipals(open());
    revision = 2;
    await listPrincipals(open());

    expect(looked).toHaveLength(2);
  });

  it('keeps what a daemon of another version describes', async () => {
    const { open, looked, sent } = world({
      described: describes({ contractVersion: 99 }),
      respond: principals,
      ports: { descriptions: new OperationDescriptions() },
    });

    await listPrincipals(open());
    await listPrincipals(open());

    expect(looked).toHaveLength(1);
    expect(sent.map(({ reference }) => reference?.contractVersion)).toEqual([99, 99]);
  });

  it('is not used by a client that does not know which catalog is published', async () => {
    const { client, looked } = world({
      respond: principals,
      ports: { descriptions: new OperationDescriptions() },
    });

    await client.read(operations.identity.listPrincipals, {});
    await client.read(operations.identity.listPrincipals, {});

    expect(looked).toHaveLength(2);
  });

  it.each(['OPERATION_DIGEST_STALE', 'OPERATION_VERSION_STALE'])(
    'forgets a description after %s',
    async (code) => {
      const { client, looked } = world({
        respond: rejects(code),
        ports: { descriptions: new OperationDescriptions() },
      });

      await client.capabilities();
      await client.change(operations.identity.revokeCredential, credential);
      await client.change(operations.identity.revokeCredential, credential);

      expect(looked).toHaveLength(2);
    },
  );

  it('does not keep that an operation is unavailable', async () => {
    let availability = 'unavailable';
    const { client, sent } = world({
      described: (operationId) => ({ ...describes()(operationId), availability }),
      respond: answers(revoked),
      ports: { descriptions: new OperationDescriptions() },
    });

    await client.capabilities();
    const before = await client.change(operations.identity.revokeCredential, credential);
    availability = 'available';
    const after = await client.change(operations.identity.revokeCredential, credential);

    expect([before.kind, after.kind]).toEqual(['unavailable', 'succeeded']);
    expect(sent).toHaveLength(1);
  });

  it('is never asked about an emergency stop', async () => {
    let contractVersion = 98;
    const { client, sent } = world({
      described: (operationId) => describes({ contractVersion })(operationId),
      respond: answers(stopped),
      ports: { descriptions: new OperationDescriptions() },
    });

    await client.capabilities();
    await client.change(operations.emergency.stop, everything);
    contractVersion = 99;
    await client.change(operations.emergency.stop, everything);

    expect(sent.map(({ reference }) => reference?.contractVersion)).toEqual([98, 99]);
  });
});

describe('a description', () => {
  it.each([
    ['by its key', operations.actions.propose, 'by-key'],
    ['in no way', operations.emergency.stop, 'none'],
  ] as const)('says that a change is recovered %s', async (_name, { contract }, recovery) => {
    const { client } = world({ respond: answers(revoked) });

    expect(await client.describe(contract.operationId)).toEqual({
      kind: 'described',
      reference: publishedOperationReference(contract),
      recovery,
    });
  });

  it('says when it cannot tell how a change is recovered', async () => {
    const { client } = world({ described: describes({}, {}), respond: answers(revoked) });

    expect(await client.describe(operations.actions.propose.contract.operationId)).toMatchObject({
      kind: 'described',
      recovery: 'unreadable',
    });
  });
});

describe('the words for an answer of another version', () => {
  const gap = { operationId: 'action.cancel', daemonVersion: 2, clientVersion: 3 };

  it.each([
    [{ kind: 'versions-differ', gap: { ...gap, older: 'daemon' } }, ['version 2', 'version 3']],
    [
      {
        kind: 'versions-differ',
        gap: { ...gap, daemonVersion: 3, older: 'undetermined' },
      },
      ['version 3', 'differently'],
    ],
    [{ kind: 'operation-unknown-to-client' }, ['does not know']],
  ] as const)('name the operation and both sides: %o', (mismatch, words) => {
    const message = mismatchOf('action.cancel', { mismatch });

    for (const word of ['action.cancel', 'Stendar build', ...words]) {
      expect(message).toContain(word);
    }
  });

  it('are left out when both sides have the same version', () => {
    expect(
      mismatchOf('action.cancel', { fault: { kind: 'lost', cause: undefined } }),
    ).toBeUndefined();
  });

  it.each([
    [{ kind: 'breaks-contract', cause: undefined }, true],
    [{ kind: 'answers-something-else' }, true],
    [{ kind: 'answers-another-request', answeredRequestId: 'another' }, false],
    [{ kind: 'lost', cause: undefined }, false],
  ] as const)('blame the versions for an answer that cannot be read only: %o', (fault, blamed) => {
    const message = mismatchOf('action.cancel', {
      fault,
      mismatch: { kind: 'versions-differ', gap: { ...gap, older: 'daemon' } },
    });

    expect(message?.includes('cannot read the answer')).toBe(blamed);
  });
});

describe('waiting for a record', () => {
  const { record, version } = claimedFor(requestId);
  const asked = WaitRequestSchema.omit({ requestId: true }).parse({
    record,
    lastObservedVersion: version,
    durationMs: 1,
  });
  const waiting = (waited: object) =>
    world({ respond: answers(revoked), waited: { record, version, ...waited } }).client.wait(asked);

  it('leaves out the value that no contract covers', async () => {
    const changed = { ...version, value: 3 };

    expect(
      await waiting({ kind: 'record-changed', version: changed, value: { state: 'claimed' } }),
    ).toEqual({ kind: 'record-changed', record, version: changed });
  });

  it.each([
    { name: 'another record', waited: { record: { ...record, recordId: anotherId } } },
    { name: 'another type of record', waited: { record: { ...record, recordType: 'action' } } },
  ])('refuses an answer about $name', async ({ waited }) => {
    for (const outcome of [
      { kind: 'record-changed', version: { ...version, value: 3 }, value: null },
      { kind: 'record-unchanged', continuationAfterMs: 1 },
    ]) {
      await expect(waiting({ ...outcome, ...waited })).rejects.toMatchObject({
        name: 'ClientProtocolError',
        code: 'MALFORMED_RESPONSE',
      });
    }
  });

  it.each([
    { kind: 'record-changed', version, value: null },
    { kind: 'record-unchanged', version: { ...version, value: 3 }, continuationAfterMs: 1 },
  ])('refuses a version that $kind contradicts', async (waited) => {
    await expect(waiting(waited)).rejects.toMatchObject({ code: 'MALFORMED_RESPONSE' });
  });
});

describe('recovery of a change whose answer was lost', () => {
  const claimLost = async (change: Partial<World>) => {
    const { client, sent, flights } = world({ respond: fails(lost), ...change });
    const result = await client.change(operations.connections.claimRequest, { requestId });
    return { result, sent, flights };
  };
  const { stateEffect, lifecycle } = operations.connections.claimRequest.contract;

  it('is promised when the daemon keeps a record of it and offers to read it', async () => {
    const { result, flights } = await claimLost({});

    expect(result).toMatchObject({ kind: 'outcome-unknown', recoverable: true });
    expect(flights).toMatchObject([{ change: { recoverable: true } }]);
  });

  it.each([
    [
      'the daemon keeps no record of it',
      {
        described: describes(
          {},
          { stateEffect, lifecycle: { ...lifecycle, recovery: { kind: 'not-applicable' } } },
        ),
      },
    ],
    ['the daemon describes no readable recovery', { described: describes({}, { stateEffect }) }],
    ['the daemon offers no way to read one', { facilities: ['describe', 'invoke'] }],
    ['the daemon does not say what it offers', { facilities: new Error('no answer') }],
  ] as const)('is not promised when %s', async (_name, change) => {
    const { result, sent, flights } = await claimLost(change);

    expect(result).toMatchObject({
      kind: 'outcome-unknown',
      recoverable: false,
      idempotencyKey: sent[0]?.idempotencyKey,
    });
    expect(sent).toHaveLength(1);
    expect(flights).toMatchObject([{ change: { recoverable: false } }]);
  });

  const methodsSigned = async (change: (client: OperationClient) => Promise<unknown>) => {
    const { client, signed } = world({ respond: fails(lost) });
    await change(client);
    return signed.map(({ method }) => method);
  };

  it('is asked about once, before the first change that needs it', async () => {
    const claim = operations.connections.claimRequest;
    const methods = await methodsSigned(async (client) => {
      await client.change(claim, { requestId });
      await client.change(claim, { requestId: `cer_${'b'.repeat(32)}` });
    });

    expect(methods).toEqual([
      'client.capabilities.read',
      'client.operation.describe',
      claim.contract.operationId,
      'client.operation.describe',
      claim.contract.operationId,
    ]);
  });

  it.each([
    [
      'an emergency stop',
      'authority.emergency.stop',
      (client: OperationClient) => client.change(operations.emergency.stop, everything),
    ],
    [
      'a change without a key',
      'identity.credential.revoke',
      (client: OperationClient) => client.change(operations.identity.revokeCredential, credential),
    ],
  ])('is never asked about before %s', async (_name, operationId, change) => {
    expect(await methodsSigned(change)).toEqual(['client.operation.describe', operationId]);
  });
});

describe('a call by name', () => {
  const revoke = operations.identity.revokeCredential;
  const reference = publishedOperationReference(revoke.contract);
  const claim = publishedOperationReference(operations.connections.claimRequest.contract);
  const another = { ...revoked, credentialId: `ncr_${'b'.repeat(32)}` };

  it('keeps a query on the route that refuses changes', async () => {
    const { client, sent, looked } = world({ respond: rejects('OPERATION_UNKNOWN') });

    const result = await queryByName(client, { ...queryFor(revoke), arguments: credential });

    expect(result.kind).toBe('rejected');
    expect(sent).toMatchObject([{ route: 'query' }]);
    expect(looked).toEqual([]);
  });

  it.each([
    ['the subject it asked about', policyAt(3), 3, 'succeeded'],
    ['another subject', policyAt(4), 3, 'answers-something-else'],
    ['garbage', 'garbage', 3, 'breaks-contract'],
  ] as const)('checks a query answered with %s', async (_name, output, revision, expected) => {
    const { client } = world({ respond: answers(output) });

    const result = await queryByName(client, {
      ...queryFor(operations.settings.readPolicy),
      arguments: { revision },
    });

    expect(result.kind === 'unreadable' ? result.fault.kind : result.kind).toBe(expected);
  });

  it.each([{ contractVersion: 99 }, { contractDigest: otherDigest }])(
    'names both versions when a query that names another one gets another shape: %o',
    async (named) => {
      const { client } = world({ respond: answers('garbage') });

      expect(
        await queryByName(client, {
          ...queryFor(operations.settings.readPolicy),
          ...named,
          arguments: { revision: 3 },
        }),
      ).toMatchObject({ kind: 'unreadable', mismatch: { kind: 'versions-differ' } });
    },
  );

  it('checks an invocation as its typed call would be', async () => {
    const { client, sent } = world({ respond: answers(another) });

    expect(await invokeByName(client, reference, credential)).toMatchObject({
      kind: 'outcome-unknown',
      fault: { kind: 'answers-something-else' },
    });
    await invokeByName(client, reference, credential);
    await client.change(revoke, credential);
    expect(sent).toHaveLength(1);
  });

  it('sends the identity its caller typed', async () => {
    const { client, sent } = world({ respond: answers(claimedFor(requestId)) });
    const input = { requestId, idempotencyKey: 'my-key', callerRequestId: 'mine' };

    const result = await invokeByName(client, claim, input, {
      requestId: 'mine',
      idempotencyKey: 'my-key',
    });

    expect(result.kind).toBe('succeeded');
    expect(sent).toMatchObject([{ requestId: 'mine', idempotencyKey: 'my-key', input }]);
  });

  it('tells two keys inside the input apart', async () => {
    const { client, sent } = world({ respond: answers(claimedFor(requestId)) });

    await invokeByName(client, claim, { requestId, idempotencyKey: 'one' });
    await invokeByName(client, claim, { requestId, idempotencyKey: 'two' });

    expect(sent).toHaveLength(2);
  });

  it('calls a change without a key unrecoverable', async () => {
    const { client } = world({ respond: answers('garbage') });

    expect(await invokeByName(client, claim, { requestId })).toMatchObject({
      kind: 'outcome-unknown',
      recoverable: false,
    });
  });

  it('sends one decision once, whatever proof comes with it', async () => {
    const { client, sent } = world({ respond: answers('garbage') });
    const approve = publishedOperationReference(operations.proposals.approve.contract);
    const actionId = `act_${'a'.repeat(32)}`;

    await invokeByName(client, approve, { actionId, challengeId: 'one', signature: 'one' });
    await invokeByName(client, approve, { actionId, challengeId: 'two', signature: 'two' });

    expect(sent).toHaveLength(1);
  });

  it('keeps a refusal apart from a success', async () => {
    const { client } = world({ respond: answers({ kind: 'rejected', reason: 'missing' }) });

    expect((await invokeByName(client, reference, credential)).kind).toBe('refused');
  });

  it('leaves a stale reference to the daemon', async () => {
    const { client, sent } = world({ respond: rejects('OPERATION_VERSION_STALE') });

    const result = await invokeByName(client, { ...reference, contractVersion: 7 }, credential);

    expect(result).toMatchObject({
      kind: 'rejected',
      rejection: { code: 'OPERATION_VERSION_STALE' },
    });
    expect(sent).toMatchObject([{ reference: { contractVersion: 7 } }]);
  });

  it('looks a newer daemon up again when its reference is newer than this build', async () => {
    let newer = false;
    const { client } = world({
      described: (operationId) =>
        (newer
          ? describes({ contractVersion: 99 }, { stateEffect: { kind: 'mutation' } })
          : describes())(operationId),
      respond: answers('garbage'),
      ports: { descriptions: new OperationDescriptions() },
    });
    const asking = publishedOperationReference(operations.settings.readPolicy.contract);

    await client.capabilities();
    await client.describe(asking.operationId);
    newer = true;

    expect(
      await invokeByName(client, { ...asking, contractVersion: 99 }, { revision: 3 }),
    ).toMatchObject({ kind: 'outcome-unknown', mismatch: { kind: 'versions-differ' } });
  });

  it('reports an input that cannot be written down as not sent', async () => {
    const { client, sent } = world({ respond: answers(revoked) });

    expect(await invokeByName(client, reference, { credentialId: 1n })).toMatchObject({
      kind: 'not-sent',
      because: { kind: 'preparation-failed' },
    });
    expect(sent).toEqual([]);
  });

  it.each([
    ['mutation', 'outcome-unknown'],
    ['read', 'unreadable'],
  ] as const)('sends an unknown %s once and calls it %s', async (effect, kind) => {
    const unknown = OperationReferenceSchema.parse({
      ...reference,
      operationId: 'future.operation.run',
    });
    const { client, sent } = world({
      described: () => ({
        kind: 'operation-described',
        contract: unknown,
        artifact: { stateEffect: { kind: effect } },
      }),
      respond: answers({ kind: 'anything' }),
    });

    expect(await invokeByName(client, unknown, {})).toMatchObject({
      kind,
      mismatch: { kind: 'operation-unknown-to-client' },
    });
    expect(sent).toHaveLength(1);
  });
});

describe('an answer', () => {
  it('is told from a copy of itself', async () => {
    const { client } = world({ respond: answers(revoked) });

    const result = await client.change(operations.identity.revokeCredential, credential);

    if (result.kind !== 'succeeded') throw new Error('expected an answer');
    expect([isAnswered(result.answer), isAnswered({ ...result.answer })]).toEqual([true, false]);
  });
});

describe('a client whose caller gave up', () => {
  it('sends nothing, and says so', async () => {
    const client = openOperationClient({
      socketPath: '/nonexistent/stendar.sock',
      trustRecordPath: '/nonexistent/trust.json',
      signal: AbortSignal.abort(),
      credentialFor: () => undefined,
    });

    const results = [
      await client.change(operations.emergency.stop, everything),
      await client.read(operations.identity.listPrincipals, {}),
    ];

    expect(results.map(({ kind }) => kind)).toEqual(['not-sent', 'not-sent']);
  });
});
