import { describe, expect, it } from 'vitest';
import { OperationReferenceSchema } from '@stendar/control/contracts/domain-envelopes';
import {
  CLIENT_PROTOCOL_CREDENTIAL_REVISION,
  ClientProtocolError,
  ClientProtocolCredentialSchema,
  createClientProtocolAuthorizationHeader,
  HumanSessionTranscriptSchema,
  InvocationRequestSchema,
  parseClientProtocolAuthorizationHeader,
  QueryRequestSchema,
} from '../src/index.js';

const operation = OperationReferenceSchema.parse({
  revision: 'operation-reference.v1',
  kind: 'operation-reference',
  operationId: 'fixture.account.read',
  contractVersion: 1,
  inputDigest: '1'.repeat(64),
  outputDigest: '2'.repeat(64),
  contractDigest: '3'.repeat(64),
});

describe('client protocol authentication framing', () => {
  it('round-trips each typed authentication credential through the authorization header', () => {
    const credentials = [
      {
        kind: 'non-human-credential',
        secret: 'stendar_agent_fixture',
      },
      {
        kind: 'human-session-proof',
        sessionId: 'session-1',
        signature: 'c2lnbmF0dXJl',
        transcript: {
          revision: 'human-session-transcript.v1',
          runtimeInstanceId: 'instance-1',
          sessionId: 'session-1',
          method: 'authority.decision-challenge.begin',
          payloadDigest: '1'.repeat(64),
          requestId: 'request-1',
          timestamp: '2026-09-22T12:00:00.000Z',
        },
      },
    ] as const;

    for (const credential of credentials) {
      expect(
        parseClientProtocolAuthorizationHeader(createClientProtocolAuthorizationHeader(credential)),
      ).toEqual(ClientProtocolCredentialSchema.parse(credential));
    }
  });

  it('rejects malformed authentication headers before authentication', () => {
    expect(() => parseClientProtocolAuthorizationHeader('Bearer fixture-token')).toThrow(
      ClientProtocolError,
    );
    expect(() => parseClientProtocolAuthorizationHeader('Stendar !!!')).toThrow(
      ClientProtocolError,
    );
  });

  it('rejects a human-session-proof whose outer session identifier disagrees with the signed transcript', () => {
    const header = `Stendar ${CLIENT_PROTOCOL_CREDENTIAL_REVISION}.${Buffer.from(
      JSON.stringify({
        kind: 'human-session-proof',
        sessionId: 'session-lookup',
        signature: 'c2lnbmF0dXJl',
        transcript: {
          revision: 'human-session-transcript.v1',
          runtimeInstanceId: 'instance-1',
          sessionId: 'session-signed',
          method: 'authority.decision-challenge.begin',
          payloadDigest: '1'.repeat(64),
          requestId: 'request-1',
          timestamp: '2026-09-22T12:00:00.000Z',
        },
      }),
    ).toString('base64url')}`;

    let thrown: unknown;
    try {
      parseClientProtocolAuthorizationHeader(header);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({
      name: 'ClientProtocolError',
      status: 400,
      code: 'MALFORMED_FRAME',
    });
  });
});

describe('client protocol query request framing', () => {
  const query = (fields: Readonly<Record<string, unknown>>) =>
    QueryRequestSchema.safeParse({
      queryKind: operation.operationId,
      contractVersion: operation.contractVersion,
      contractDigest: operation.contractDigest,
      arguments: { limit: 1 },
      requestId: 'request-cursor',
      ...fields,
    }).success;
  const sealedCursor = (characters: number) =>
    `${'7b'.repeat(characters).slice(0, characters - 65)}.${'e'.repeat(64)}`;

  it('accepts a query cursor of 1 to 2,048 protocol identifier characters, including sealed hex cursors longer than the 256-character identifier limit', () => {
    expect(
      ['a', 'a'.repeat(256), sealedCursor(257), sealedCursor(2_048)].map((cursor) =>
        query({ cursor }),
      ),
    ).toEqual([true, true, true, true]);
  });

  it('rejects a query cursor that is empty, longer than 2,048 characters, starts with a separator, or holds a character outside the protocol identifier set', () => {
    expect(
      [
        '',
        sealedCursor(2_049),
        `.${'e'.repeat(64)}`,
        'abc+def.0123',
        'abc=.0123',
        'abc def.0123',
        'abc/def.0123',
        'abc\u00e9.0123',
        'abc\n.0123',
      ].map((cursor) => query({ cursor })),
    ).toEqual([false, false, false, false, false, false, false, false, false]);
  });

  it('keeps requestId, idempotencyKey, sessionId, and runtimeInstanceId at 256 protocol identifier characters while the query cursor is longer', () => {
    const transcript = (fields: Readonly<Record<string, unknown>>) =>
      HumanSessionTranscriptSchema.safeParse({
        revision: 'human-session-transcript.v1',
        runtimeInstanceId: 'runtime-1',
        sessionId: 'session-1',
        method: 'operation.invoke',
        payloadDigest: 'd'.repeat(64),
        requestId: 'request-1',
        timestamp: '2026-10-31T12:00:00.000Z',
        ...fields,
      }).success;
    const invocation = (idempotencyKey: string) =>
      InvocationRequestSchema.safeParse({ operation, input: {}, idempotencyKey }).success;
    const lengths = [256, 257] as const;

    expect({
      requestId: lengths.map((length) => query({ requestId: 'r'.repeat(length) })),
      idempotencyKey: lengths.map((length) => invocation('k'.repeat(length))),
      sessionId: lengths.map((length) => transcript({ sessionId: 's'.repeat(length) })),
      runtimeInstanceId: lengths.map((length) =>
        transcript({ runtimeInstanceId: 'i'.repeat(length) }),
      ),
    }).toEqual({
      requestId: [true, false],
      idempotencyKey: [true, false],
      sessionId: [true, false],
      runtimeInstanceId: [true, false],
    });
  });
});
