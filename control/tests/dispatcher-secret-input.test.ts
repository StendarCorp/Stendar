import { generateKeyPairSync } from 'node:crypto';
import { Effect, Logger, References } from 'effect';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  DISPATCHER_INVOCATION_REJECTION_CODES,
  defineOperation,
  type OperationDefinition,
} from '@stendar/control/contracts';
import {
  DISCLOSURE_DIAGNOSTIC_LOG_ANNOTATION,
  OperationRegistryValidationError,
  makeOperationDispatcher,
  makeOperationRegistry,
} from '@stendar/control/contracts/assembly';
import {
  OperationIdSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
  VerifiedPrincipalContextSchema,
} from '@stendar/control/contracts/domain-envelopes';

const operationId = 'fixture.credential.fulfill';

const FulfillmentInputSchema = z
  .object({ keyName: z.string(), privateKeyPem: z.string() })
  .strict();

type FulfillmentInput = z.infer<typeof FulfillmentInputSchema>;

const PublishedPropertiesSchema = z.record(z.string(), z.record(z.string(), z.unknown()));

const secretInputContract = (overrides: {
  readonly input?: z.ZodType;
  readonly output?: z.ZodType;
  readonly secretInputFields?: readonly string[];
  readonly inputBytes?: number;
}) => ({
  operationId: OperationIdSchema.parse(operationId),
  owner: 'control.fixture',
  contractVersion: 1,
  input: overrides.input ?? FulfillmentInputSchema,
  output: overrides.output ?? z.unknown(),
  sharedEnvelopeRevisions: ['operation-reference.v1'],
  compatibility: { kind: 'exact' as const },
  execution: { kind: 'immediate' as const },
  stateEffect: { kind: 'mutation' as const },
  authorityEffect: { kind: 'neither' as const },
  access: {
    audience: 'human' as const,
    principalClass: 'human-session' as const,
    requiredScopes: ['fixture.human'],
    presence: 'none' as const,
    disclosureProfile: 'fixture.result.summary',
    sizeBounds: { inputBytes: overrides.inputBytes ?? 8192, outputBytes: 8192 },
    secretInputFields: [...(overrides.secretInputFields ?? ['privateKeyPem'])],
  },
  lifecycle: {
    recovery: { kind: 'not-applicable' as const },
    wait: { kind: 'not-applicable' as const },
    pagination: { kind: 'not-applicable' as const },
    freshness: { kind: 'not-applicable' as const },
    cancellationRequest: { kind: 'not-applicable' as const },
    stableInvocationRejectionCodes: [...DISPATCHER_INVOCATION_REJECTION_CODES],
  },
});

const fulfillmentOperation = (
  handler: (input: FulfillmentInput) => Promise<unknown>,
  overrides: Parameters<typeof secretInputContract>[0] = {},
): OperationDefinition =>
  defineOperation({
    contract: secretInputContract(overrides),
    handler: async (input: unknown) => handler(FulfillmentInputSchema.parse(input)),
  });

describe('secret-bearing input discovery', () => {
  it('marks each listed input property write-only in the published input schema and leaves unlisted properties unmarked', () => {
    const registry = makeOperationRegistry([fulfillmentOperation(async () => ({}))]);
    const properties = PublishedPropertiesSchema.parse(
      registry.describe(OperationIdSchema.parse(operationId))?.inputJsonSchema.properties,
    );

    expect(properties.privateKeyPem).toMatchObject({ type: 'string', writeOnly: true });
    expect(properties.keyName).toEqual({ type: 'string' });
  });
});

const registrationFailure = (definition: OperationDefinition): unknown => {
  try {
    makeOperationRegistry([definition]);
  } catch (cause) {
    return cause;
  }
  return undefined;
};

describe('secret-bearing input registration', () => {
  it('refuses to register a secret input field that names no property of the input schema', () => {
    const failure = registrationFailure(
      fulfillmentOperation(async () => ({}), { secretInputFields: ['privateKey'] }),
    );

    expect(failure).toBeInstanceOf(OperationRegistryValidationError);
    expect(failure).toMatchObject({ operationId, rule: 'secret-input-field-unknown' });
  });

  it('refuses to register a secret input field when the input schema is not an object schema', () => {
    const failure = registrationFailure(
      fulfillmentOperation(async () => ({}), {
        input: z.union([FulfillmentInputSchema, z.object({ privateKeyPem: z.string() }).strict()]),
      }),
    );

    expect(failure).toBeInstanceOf(OperationRegistryValidationError);
    expect(failure).toMatchObject({ operationId, rule: 'secret-input-field-unknown' });
  });

  it('refuses to register a secret input field whose property is not a string schema', () => {
    const failure = registrationFailure(
      fulfillmentOperation(async () => ({}), {
        input: z.object({ keyName: z.string(), privateKeyPem: z.number() }).strict(),
      }),
    );

    expect(failure).toBeInstanceOf(OperationRegistryValidationError);
    expect(failure).toMatchObject({ operationId, rule: 'secret-input-field-not-string' });
  });

  it('rejects a secret input field listing that repeats a name, lists no names or more than eight, or breaks the name pattern as a malformed contract', () => {
    const listings = [
      ['privateKeyPem', 'privateKeyPem'],
      Array.from({ length: 9 }, (_, index) => `field${index}`),
      ['PrivateKeyPem'],
      ['private_key_pem'],
      [],
    ];

    for (const secretInputFields of listings) {
      expect(
        registrationFailure(fulfillmentOperation(async () => ({}), { secretInputFields })),
      ).toMatchObject({ operationId, rule: 'malformed-contract' });
    }
  });

  it('registers a secret input field whose property is an optional string schema', () => {
    const registry = makeOperationRegistry([
      fulfillmentOperation(async () => ({}), {
        input: z.object({ keyName: z.string(), privateKeyPem: z.string().optional() }).strict(),
      }),
    ]);
    const properties = PublishedPropertiesSchema.parse(
      registry.describe(OperationIdSchema.parse(operationId))?.inputJsonSchema.properties,
    );

    expect(properties.privateKeyPem).toEqual({ type: 'string', writeOnly: true });
  });
});

describe('secret-bearing input contract digest', () => {
  it('publishes the listed secret input fields in sorted order so listing order never changes the contract digest', () => {
    const describeListing = (secretInputFields: readonly string[]) =>
      makeOperationRegistry([
        fulfillmentOperation(async () => ({}), { secretInputFields }),
      ]).describe(OperationIdSchema.parse(operationId));
    const forward = describeListing(['privateKeyPem', 'keyName']);
    const reversed = describeListing(['keyName', 'privateKeyPem']);

    expect(forward?.artifact.access).toMatchObject({
      secretInputFields: ['keyName', 'privateKeyPem'],
    });
    expect(forward?.contractDigest).toBe(reversed?.contractDigest);
    expect(forward?.contractDigest).not.toBe(describeListing(['privateKeyPem'])?.contractDigest);
  });
});

const humanPrincipal = VerifiedPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human_01',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime_01',
  sessionId: 'session_01',
  authenticatedAt: '2026-10-20T18:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'workspace_01',
  scopes: ['fixture.human'],
});

const trace = TraceCorrelationSchema.parse({
  revision: 'trace-correlation.v1',
  kind: 'trace-correlation',
  traceId: 'trace_secret_input',
  requestId: 'request_secret_input',
});

const generatedPrivateKey = () =>
  generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;

const generatedPrivateKeyPem = (): string =>
  generatedPrivateKey().export({ type: 'sec1', format: 'pem' }).toString();

const generatedUnarmoredPrivateKey = (): string =>
  generatedPrivateKey().export({ type: 'sec1', format: 'der' }).toString('hex');

const SPECIFIED_MINIMUM_SECRET_LENGTH = 8;

const sharesAnyMinimumLengthRun = (text: string, value: string): boolean =>
  Array.from({ length: value.length - SPECIFIED_MINIMUM_SECRET_LENGTH + 1 }, (_, start) =>
    value.slice(start, start + SPECIFIED_MINIMUM_SECRET_LENGTH),
  ).some((run) => text.includes(run));

const invokeFulfillment = async (input: {
  readonly submitted: unknown;
  readonly handler: (input: FulfillmentInput) => Promise<unknown>;
  readonly output?: z.ZodType;
  readonly inputBytes?: number;
}) => {
  const registry = makeOperationRegistry([
    fulfillmentOperation(input.handler, {
      ...(input.output === undefined ? {} : { output: input.output }),
      ...(input.inputBytes === undefined ? {} : { inputBytes: input.inputBytes }),
    }),
  ]);
  const dispatcher = makeOperationDispatcher({
    registry,
    diagnosticReference: () => 'diagnostic_secret_input',
    disclosureProfiles: { 'fixture.result.summary': (output) => output },
  });
  const published = registry.describe(OperationIdSchema.parse(operationId));
  const diagnostics: unknown[] = [];
  const recorder = Logger.make(({ fiber }) => {
    const annotations = fiber.getRef(References.CurrentLogAnnotations);
    if (Object.hasOwn(annotations, DISCLOSURE_DIAGNOSTIC_LOG_ANNOTATION)) {
      diagnostics.push(annotations[DISCLOSURE_DIAGNOSTIC_LOG_ANNOTATION]);
    }
  });
  const result = await Effect.runPromise(
    dispatcher
      .dispatch({
        principal: humanPrincipal,
        operation: OperationReferenceSchema.parse({
          revision: 'operation-reference.v1',
          kind: 'operation-reference',
          operationId: published?.operationId,
          contractVersion: published?.contractVersion,
          inputDigest: published?.inputDigest,
          outputDigest: published?.outputDigest,
          contractDigest: published?.contractDigest,
        }),
        input: input.submitted,
        trace,
      })
      .pipe(Effect.provide(Logger.layer([recorder]))),
  );
  return { result, diagnostics };
};

const disclosureFailure = {
  revision: 'disclosure-failure.v1',
  kind: 'disclosure-failure',
  code: 'DISCLOSURE_FAILED',
  diagnosticReference: 'diagnostic_secret_input',
  trace,
};

describe('secret-bearing input disclosure', () => {
  it('refuses output that returns the submitted private key without any part of the key', async () => {
    const privateKeyPem = generatedPrivateKeyPem();
    const echoed = await invokeFulfillment({
      submitted: { keyName: 'organizations/fixture/apiKeys/primary', privateKeyPem },
      output: z.object({ echoed: z.string() }).strict(),
      handler: async (submitted) => ({ echoed: submitted.privateKeyPem }),
    });

    expect(echoed.result).toEqual(disclosureFailure);
    expect(sharesAnyMinimumLengthRun(JSON.stringify(echoed), privateKeyPem)).toBe(false);
  });

  it('refuses output with a string that contains the submitted private key without any part of the key', async () => {
    const privateKeyPem = generatedPrivateKeyPem();
    const embedded = await invokeFulfillment({
      submitted: { keyName: 'organizations/fixture/apiKeys/primary', privateKeyPem },
      output: z.object({ echoed: z.string() }).strict(),
      handler: async (submitted) => ({
        echoed: `imported ${submitted.privateKeyPem} into custody`,
      }),
    });

    expect(embedded.result).toEqual(disclosureFailure);
    expect(sharesAnyMinimumLengthRun(JSON.stringify(embedded), privateKeyPem)).toBe(false);
  });

  it('returns output that echoes an unlisted input field unchanged', async () => {
    const keyName = 'organizations/fixture/apiKeys/primary';
    const { result } = await invokeFulfillment({
      submitted: { keyName, privateKeyPem: generatedPrivateKeyPem() },
      output: z.object({ keyName: z.string() }).strict(),
      handler: async (submitted) => ({ keyName: submitted.keyName }),
    });

    expect(result).toMatchObject({ kind: 'normalized-result', output: { keyName } });
  });

  it('refuses a handler error whose message contains the submitted private key without the message', async () => {
    const privateKeyPem = generatedPrivateKeyPem();
    const { result, diagnostics } = await invokeFulfillment({
      submitted: { keyName: 'organizations/fixture/apiKeys/primary', privateKeyPem },
      handler: async (submitted) => {
        throw new Error(`custody rejected ${submitted.privateKeyPem}`);
      },
    });

    expect(result).toEqual(disclosureFailure);
    const serialized = JSON.stringify({ result, diagnostics });
    expect(serialized).not.toContain('custody rejected');
    expect(sharesAnyMinimumLengthRun(serialized, privateKeyPem)).toBe(false);
  });

  it('refuses output that echoes a submitted secret the secret-material patterns do not recognise and names only its output path', async () => {
    const privateKeyPem = generatedUnarmoredPrivateKey();
    const { result, diagnostics } = await invokeFulfillment({
      submitted: { keyName: 'organizations/fixture/apiKeys/primary', privateKeyPem },
      output: z.object({ items: z.array(z.object({ note: z.string() }).strict()) }).strict(),
      handler: async (submitted) => ({
        items: [{ note: 'stored' }, { note: `stored ${submitted.privateKeyPem} for later` }],
      }),
    });

    expect(result).toEqual(disclosureFailure);
    expect(diagnostics).toMatchObject([{ fieldPaths: [['output', 'items', 1, 'note']] }]);
    expect(sharesAnyMinimumLengthRun(JSON.stringify({ result, diagnostics }), privateKeyPem)).toBe(
      false,
    );
  });

  it('refuses an echoed secret value of eight characters or more and returns a shorter echoed value unchanged', async () => {
    const echo = (privateKeyPem: string) =>
      invokeFulfillment({
        submitted: { keyName: 'organizations/fixture/apiKeys/primary', privateKeyPem },
        output: z.object({ echoed: z.string() }).strict(),
        handler: async (submitted) => ({ echoed: submitted.privateKeyPem }),
      });

    await expect(echo('k7Q2m9x')).resolves.toMatchObject({
      result: { kind: 'normalized-result', output: { echoed: 'k7Q2m9x' } },
    });
    await expect(echo('k7Q2m9xP')).resolves.toMatchObject({ result: disclosureFailure });
  });

  it('refuses output whose object key contains a submitted secret and redacts that key from the diagnostic path', async () => {
    const privateKeyPem = generatedUnarmoredPrivateKey();
    const { result, diagnostics } = await invokeFulfillment({
      submitted: { keyName: 'organizations/fixture/apiKeys/primary', privateKeyPem },
      output: z.object({ labels: z.record(z.string(), z.string()) }).strict(),
      handler: async (submitted) => ({ labels: { [`key-${submitted.privateKeyPem}`]: 'stored' } }),
    });

    expect(result).toEqual(disclosureFailure);
    expect(diagnostics).toMatchObject([{ fieldPaths: [['output', 'labels', '[redacted]']] }]);
    expect(sharesAnyMinimumLengthRun(JSON.stringify({ result, diagnostics }), privateKeyPem)).toBe(
      false,
    );
  });

  it('redacts a declared output property name that contains a submitted secret from the diagnostic path', async () => {
    const { result, diagnostics } = await invokeFulfillment({
      submitted: { keyName: 'organizations/fixture/apiKeys/primary', privateKeyPem: 'storedNote' },
      output: z.object({ storedNote: z.string() }).strict(),
      handler: async () => ({ storedNote: 'stored' }),
    });

    expect(result).toEqual(disclosureFailure);
    expect(diagnostics).toMatchObject([{ fieldPaths: [['output', '[redacted]']] }]);
    expect(JSON.stringify(diagnostics)).not.toContain('storedNote');
  });
});

describe('secret-bearing input rejection', () => {
  it('rejects invalid input that carries the private key with the constant input-invalid issue and no part of the key', async () => {
    const privateKeyPem = generatedPrivateKeyPem();
    let invocations = 0;
    const { result, diagnostics } = await invokeFulfillment({
      submitted: { keyName: 17, privateKeyPem },
      handler: async () => {
        invocations += 1;
        return {};
      },
    });

    expect(result).toMatchObject({
      kind: 'invocation-rejected',
      code: 'INPUT_INVALID',
      fieldIssues: [
        {
          path: ['input'],
          code: 'INPUT_INVALID',
          message: 'operation input does not match the accepted contract',
        },
      ],
    });
    expect(diagnostics).toEqual([]);
    expect(invocations).toBe(0);
    expect(sharesAnyMinimumLengthRun(JSON.stringify(result), privateKeyPem)).toBe(false);
  });

  it('rejects oversized input that carries the private key with the constant input-too-large issue and no part of the key', async () => {
    const privateKeyPem = generatedPrivateKeyPem();
    const { result, diagnostics } = await invokeFulfillment({
      submitted: { keyName: 'organizations/fixture/apiKeys/primary', privateKeyPem },
      inputBytes: 64,
      handler: async () => ({}),
    });

    expect(result).toMatchObject({
      kind: 'invocation-rejected',
      code: 'INPUT_TOO_LARGE',
      fieldIssues: [
        {
          path: ['input'],
          code: 'INPUT_TOO_LARGE',
          message: 'operation input exceeds its size bound',
        },
      ],
    });
    expect(diagnostics).toEqual([]);
    expect(sharesAnyMinimumLengthRun(JSON.stringify(result), privateKeyPem)).toBe(false);
  });
});
