import { afterEach, describe, expect, it } from 'vitest';
import {
  OperationIdSchema,
  OperationReferenceSchema,
} from '@stendar/control/contracts/domain-envelopes';
import type { ExchangeLifecycleInput } from '../../src/exchange-lifecycle/assembly.js';
import { agentClient, issueAgent } from './exchange-lifecycle-flow.js';
import {
  authedClient,
  authenticateHuman,
  cleanupCompositionHarness,
  invokeOperation,
  startInProcessDaemon,
  temporaryLayout,
} from './composition-harness.js';
import { matching } from '../../../../tests/matchers.js';

afterEach(() => cleanupCompositionHarness());

const ordinary: ExchangeLifecycleInput = { lineagePosture: 'ordinary', executionBindings: [] };

const HIDDEN_DURABLE = 'authority.capability-controls.narrow';
const HIDDEN_IMMEDIATE = 'action.restart-hold.set';
const UNREGISTERED = 'authority.nonexistent.operation';
const GUESSES = [HIDDEN_DURABLE, HIDDEN_IMMEDIATE, UNREGISTERED];

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

const guessedReference = (operationId: string) =>
  OperationReferenceSchema.parse({
    revision: 'operation-reference.v1',
    kind: 'operation-reference',
    operationId,
    contractVersion: 1,
    inputDigest: 'a'.repeat(64),
    outputDigest: 'b'.repeat(64),
    contractDigest: 'c'.repeat(64),
  });

const unknownOperation = (requestId: unknown) => ({
  revision: 'invocation-rejected.v1',
  kind: 'invocation-rejected',
  code: 'OPERATION_UNKNOWN',
  retryable: false,
  fieldIssues: [
    {
      revision: 'field-issue.v1',
      kind: 'field-issue',
      path: ['operation'],
      code: 'OPERATION_UNKNOWN',
      message: 'operation is not available',
    },
  ],
  nextActions: [],
  trace: {
    revision: 'trace-correlation.v1',
    kind: 'trace-correlation',
    traceId: matching.stringMatching(new RegExp(`^trace-${UUID}$`)),
    requestId,
  },
});

const listenerUnavailable = (requestId: string) => ({
  revision: 'invocation-rejected.v1',
  kind: 'invocation-rejected',
  code: 'OPERATION_UNAVAILABLE',
  retryable: false,
  fieldIssues: [
    {
      revision: 'field-issue.v1',
      kind: 'field-issue',
      path: ['operation'],
      code: 'OPERATION_UNAVAILABLE',
      message: 'operation is not available',
    },
  ],
  nextActions: [],
  trace: {
    revision: 'trace-correlation.v1',
    kind: 'trace-correlation',
    traceId: matching.stringMatching(/^trace_[0-9a-f]{64}$/),
    requestId,
  },
});

const startWithAgent = async () => {
  const daemon = await startInProcessDaemon({ layout: temporaryLayout(), ...ordinary });
  const human = await authenticateHuman(daemon, 'global');
  const agent = await issueAgent(daemon, human, 'guesser', ['audit:read']);
  return { daemon, human, agent: agentClient(daemon, agent.credentialSecret) };
};

type Started = Awaited<ReturnType<typeof startWithAgent>>;

const humanGuess = ({ daemon, human }: Started, operationId: string, proofRequestId: string) => {
  const invocation = { operation: guessedReference(operationId), input: {} };
  return authedClient(
    daemon,
    human.privateKey,
    human.session,
    Buffer.from(JSON.stringify(invocation)),
    proofRequestId,
  ).invoke(invocation);
};

const visibleDurableWithoutEnvelope = async ({ agent }: Started) => {
  const visible = await agent.describe(OperationIdSchema.parse('authority.control-change.create'));
  if (visible.kind !== 'operation-described') {
    throw new Error('expected authority.control-change.create to be visible to the agent');
  }
  return agent.invoke({ operation: visible.contract, input: {} });
};

describe('a guessed operation through the composed listener', () => {
  it('answers an agent bare guess at a hidden durable, a hidden immediate, and an unregistered operation with the one dispatcher OPERATION_UNKNOWN rejection', async () => {
    const { agent } = await startWithAgent();
    const results = [];
    for (const operationId of GUESSES) {
      results.push(await agent.invoke({ operation: guessedReference(operationId), input: {} }));
    }
    expect(results).toStrictEqual(
      GUESSES.map(() => unknownOperation(matching.stringMatching(new RegExp(`^request-${UUID}$`)))),
    );
  }, 180_000);

  it('answers an agent guess carrying an idempotency key and request id at a hidden durable, a hidden immediate, and an unregistered operation with the one dispatcher OPERATION_UNKNOWN rejection traced to the caller request id', async () => {
    const { agent } = await startWithAgent();
    const results = [];
    for (const [index, operationId] of GUESSES.entries()) {
      results.push(
        await agent.invoke({
          operation: guessedReference(operationId),
          input: {},
          idempotencyKey: `guess-key-${index}`,
          requestId: `guess-request-${index}`,
        }),
      );
    }
    expect(results).toStrictEqual(
      GUESSES.map((_, index) => unknownOperation(`guess-request-${index}`)),
    );
  }, 180_000);

  it('returns DURABLE_IDENTITY_REQUIRED to an agent only for a durable operation it can see', async () => {
    const started = await startWithAgent();
    const { agent } = started;
    await expect(visibleDurableWithoutEnvelope(started)).resolves.toMatchObject({
      kind: 'invocation-rejected',
      code: 'DURABLE_IDENTITY_REQUIRED',
      fieldIssues: [{ path: ['idempotencyKey'] }],
    });
    for (const requestId of [undefined, 'hidden-request']) {
      await expect(
        agent.invoke({
          operation: guessedReference(HIDDEN_DURABLE),
          input: {},
          ...(requestId === undefined ? {} : { requestId }),
        }),
      ).resolves.toMatchObject({ kind: 'invocation-rejected', code: 'OPERATION_UNKNOWN' });
    }
  }, 180_000);

  it('keeps the human session result for authority.emergency.resume: durable identity required without an envelope and the handler answer with one', async () => {
    const { daemon, human } = await startWithAgent();
    await expect(
      invokeOperation(
        daemon,
        human.privateKey,
        human.session,
        'authority.emergency.resume',
        {},
        'resume-bare',
      ),
    ).resolves.toMatchObject({
      kind: 'invocation-rejected',
      code: 'DURABLE_IDENTITY_REQUIRED',
      fieldIssues: [{ path: ['idempotencyKey'] }],
    });
    await expect(
      invokeOperation(
        daemon,
        human.privateKey,
        human.session,
        'authority.emergency.resume',
        {
          idempotencyKey: 'resume-key',
          callerRequestId: 'resume-request',
          scope: { kind: 'global' },
        },
        'resume-enveloped',
        { idempotencyKey: 'resume-key', requestId: 'resume-request' },
      ),
    ).resolves.toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'forbidden' },
      trace: { requestId: 'resume-request' },
    });
  }, 180_000);

  it('keeps the listener OPERATION_UNAVAILABLE rejection for a human session guessing an unregistered operation', async () => {
    const started = await startWithAgent();
    await expect(humanGuess(started, UNREGISTERED, 'human-guess')).resolves.toStrictEqual(
      listenerUnavailable('unknown-operation'),
    );
  }, 180_000);
});
