import { Buffer } from 'node:buffer';
import { isDeepStrictEqual } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  ClientProtocolError,
  DescribeResultSchema,
  QueryRequestSchema,
  type ClientProtocolClient,
  type DescribeResult,
} from '@stendar/client-protocol';
import {
  connectionOperationScopeSources,
  requestOperationScopeSources,
} from '@stendar/connections/assembly';
import { providerAuthorityOperationScopeSources } from '@stendar/control/authority/provider-operations';
import { booksBalanceOperationScopeSources } from '@stendar/control/books/operations';
import { OperationContractBoundarySchema } from '@stendar/control/contracts';
import { OperationIdSchema } from '@stendar/control/contracts/domain-envelopes';
import { DAEMON_CLIENT_PROTOCOL_LIMITS } from '../../src/composition/daemon.js';
import {
  authedClient,
  authenticateHuman,
  cleanupCompositionHarness,
  emittedRegistrationInventory,
  startInProcessDaemon,
  temporaryLayout,
} from './composition-harness.js';
import { agentClient, issueAgent } from './exchange-lifecycle-flow.js';
import {
  publishedOperation,
  publishedOperationIds,
} from '../fixtures/redesign/published-operations.js';

afterEach(() => cleanupCompositionHarness());

const productionRegistrationModuleIds = [
  'local-runtime-composition',
  'local-runtime-exchange-lifecycle',
  'local-runtime-connections',
];

const declared = OperationContractBoundarySchema.shape;

const ClassifiedContractSchema = z
  .object({
    stateEffect: declared.stateEffect,
    authorityEffect: declared.authorityEffect,
    access: z.object({ audience: declared.access.shape.audience }).loose(),
  })
  .loose();

type ClassifiedContract = z.infer<typeof ClassifiedContractSchema>;

const ruleViolation = (contract: ClassifiedContract): string | undefined => {
  const authority = contract.authorityEffect.kind;
  if (contract.stateEffect.kind === 'read' && authority !== 'neither') {
    return 'a read must declare neither';
  }
  if (contract.stateEffect.kind === 'human-decision' && authority === 'neither') {
    return 'a human decision must not declare neither';
  }
  if (contract.stateEffect.kind === 'authority-change' && authority !== 'grants') {
    return 'an authority change must declare grants';
  }
  if (authority === 'grants' && contract.access.audience !== 'human') {
    return 'only a human-audience operation may declare grants';
  }
  return undefined;
};

const violationsOf = (operationId: string, candidate: unknown): readonly string[] => {
  const parsed = ClassifiedContractSchema.safeParse(candidate);
  if (!parsed.success) return [`${operationId}: no valid authority effect`];
  const violation = ruleViolation(parsed.data);
  return violation === undefined ? [] : [`${operationId}: ${violation}`];
};

const AGENT_ONLY_SCOPES = ['actions:approve-on-card'];

const RATE_LIMIT_WINDOWS_AWAITED = 4;

const rateLimited = (cause: unknown): boolean =>
  cause instanceof ClientProtocolError &&
  cause.origin === 'daemon' &&
  cause.status === 429 &&
  cause.code === 'RATE_LIMITED';

const describePastTheListenerRateLimit = async (input: {
  readonly requestIdPrefix: string;
  readonly operationId: z.infer<typeof OperationIdSchema>;
  readonly clientForAttempt: (requestId: string) => Pick<ClientProtocolClient, 'describe'>;
}): Promise<DescribeResult> => {
  let attempt = 0;
  const outcome = await vi.waitFor(
    async (): Promise<
      | { readonly kind: 'answered'; readonly answer: DescribeResult }
      | { readonly kind: 'refused'; readonly cause: unknown }
    > => {
      attempt += 1;
      try {
        const client = input.clientForAttempt(`${input.requestIdPrefix}-${String(attempt)}`);
        return { kind: 'answered', answer: await client.describe(input.operationId) };
      } catch (cause) {
        if (rateLimited(cause)) throw cause;
        return { kind: 'refused', cause };
      }
    },
    {
      timeout: DAEMON_CLIENT_PROTOCOL_LIMITS.rateLimitWindowMs * RATE_LIMIT_WINDOWS_AWAITED,
      interval: DAEMON_CLIENT_PROTOCOL_LIMITS.rateLimitWindowMs,
    },
  );
  if (outcome.kind === 'refused') throw outcome.cause;
  return outcome.answer;
};

const describedProductionOperations = async (label: string) => {
  const daemon = await startInProcessDaemon({ layout: temporaryLayout() });
  const human = await authenticateHuman(daemon, 'global');
  const humanClient = (requestId: string) =>
    authedClient(daemon, human.privateKey, human.session, Buffer.from('{}'), requestId);
  const agent = agentClient(
    daemon,
    (await issueAgent(daemon, human, `${label}-agent`, AGENT_ONLY_SCOPES)).credentialSecret,
  );
  const humanDiscovered = (
    await humanClient(`${label}-capabilities`).capabilities()
  ).operations.map((operation) => operation.operationId);
  const agentOnly: readonly string[] = (await agent.capabilities()).operations
    .map((operation) => operation.operationId)
    .filter((operationId) => !humanDiscovered.includes(operationId));
  const discovered: readonly string[] = [...humanDiscovered, ...agentOnly].sort();
  const registered = emittedRegistrationInventory()
    .registrations.filter((registration) =>
      productionRegistrationModuleIds.includes(registration.registeredByModuleId),
    )
    .map((registration) => registration.namespace)
    .sort();
  const coverageViolations = [
    ...registered
      .filter((operationId) => !discovered.includes(operationId))
      .map(
        (operationId) => `${operationId}: registered but not discovered by the human or an agent`,
      ),
    ...discovered
      .filter((operationId) => !registered.includes(operationId))
      .map((operationId) => `${operationId}: discovered but not registered in production`),
  ];
  const described: {
    readonly operationId: string;
    readonly contract: unknown;
    readonly artifact: unknown;
  }[] = [];
  for (const operationId of discovered) {
    const result = await describePastTheListenerRateLimit({
      requestIdPrefix: `${label}-describe-${operationId}`,
      operationId: OperationIdSchema.parse(operationId),
      clientForAttempt: agentOnly.includes(operationId) ? () => agent : humanClient,
    });
    if (result.kind === 'operation-described') {
      described.push({ operationId, contract: result.contract, artifact: result.artifact });
    } else {
      coverageViolations.push(`${operationId}: not described to the human or an agent`);
    }
  }
  return { described, coverageViolations };
};

const PaginatedArtifactSchema = z.looseObject({
  lifecycle: z.looseObject({ pagination: z.looseObject({ kind: z.string() }) }),
  inputSchema: z.unknown(),
});

const CursorBoundSchema = z.looseObject({
  properties: z.looseObject({
    cursor: z.looseObject({ maxLength: z.number().int().positive() }),
  }),
});

const cursorBoundViolations = (operationId: string, artifact: unknown): readonly string[] => {
  const paginated = PaginatedArtifactSchema.safeParse(artifact);
  if (!paginated.success) return [`${operationId}: no published lifecycle`];
  if (paginated.data.lifecycle.pagination.kind !== 'opaque-cursor') return [];
  const bound = CursorBoundSchema.safeParse(paginated.data.inputSchema);
  if (!bound.success) return [`${operationId}: no declared cursor bound`];
  const characters = bound.data.properties.cursor.maxLength;
  const fits = QueryRequestSchema.safeParse({
    queryKind: operationId,
    contractVersion: 1,
    contractDigest: 'a'.repeat(64),
    arguments: {},
    cursor: '0'.repeat(characters),
    requestId: 'cursor-bound',
  }).success;
  return fits
    ? []
    : [
        `${operationId}: a ${String(characters)}-character cursor does not fit the query cursor field`,
      ];
};

describe('operation authority effects', () => {
  it('every operation contract declares the authority effect its state effect and audience permit: reads change no authority, human decisions always change it, authority changes grant, and only human-only operations grant', async () => {
    const { described, coverageViolations } =
      await describedProductionOperations('authority-effects');
    const violations = [...coverageViolations];
    for (const { operationId, artifact } of described) {
      violations.push(...violationsOf(operationId, artifact));
    }
    for (const contract of [
      ...requestOperationScopeSources,
      ...providerAuthorityOperationScopeSources,
    ]) {
      violations.push(...violationsOf(contract.operationId, contract));
    }
    expect(violations).toEqual([]);
  }, 180_000);

  it('every opaque-cursor operation contract declares a cursor bound that the client protocol query cursor field accepts, so a cursor of that length pages through the query route', async () => {
    const { described, coverageViolations } = await describedProductionOperations('cursor-bounds');
    const violations = [...coverageViolations];
    for (const { operationId, artifact } of described) {
      violations.push(...cursorBoundViolations(operationId, artifact));
    }
    for (const contract of [
      ...requestOperationScopeSources,
      ...connectionOperationScopeSources,
      ...booksBalanceOperationScopeSources,
    ]) {
      violations.push(
        ...cursorBoundViolations(contract.operationId, {
          lifecycle: contract.lifecycle,
          inputSchema: z.toJSONSchema(contract.input),
        }),
      );
    }
    expect(violations).toEqual([]);
  }, 180_000);
});

describe('published operation fixtures', () => {
  it('describe exactly the operations the production daemon publishes, each with the contract and artifact the daemon describes', async () => {
    const { described, coverageViolations } =
      await describedProductionOperations('published-fixtures');
    const violations = [...coverageViolations];
    const daemonIds = described.map(({ operationId }) => operationId);
    for (const operationId of publishedOperationIds) {
      if (!daemonIds.includes(operationId)) {
        violations.push(`${operationId}: a fixture the production daemon does not describe`);
      }
    }
    for (const { operationId, contract, artifact } of described) {
      if (!publishedOperationIds.includes(operationId)) {
        violations.push(`${operationId}: described by the production daemon but not a fixture`);
        continue;
      }
      const fixture: unknown = JSON.parse(JSON.stringify(publishedOperation(operationId)));
      if (!isDeepStrictEqual(fixture, { contract, artifact })) {
        violations.push(`${operationId}: the fixture differs from the production description`);
      }
    }
    expect(violations).toEqual([]);
  }, 180_000);

  it('every published describe answer fits within the daemon client protocol response limit', () => {
    const oversized = publishedOperationIds.flatMap((operationId) => {
      const { contract, artifact } = publishedOperation(operationId);
      const answer = DescribeResultSchema.parse({
        kind: 'operation-described',
        contract,
        artifact,
        availability: 'available',
        restoringUnit: null,
        blocker: null,
      });
      const bytes = Buffer.byteLength(JSON.stringify(answer));
      return bytes > DAEMON_CLIENT_PROTOCOL_LIMITS.responseBytes
        ? [`${operationId}: ${String(bytes)} bytes`]
        : [];
    });
    expect(oversized).toEqual([]);
  });

  it('uses a fresh request ID on each rate-limited describe attempt', async () => {
    const requestIds: string[] = [];
    const answer = { kind: 'operation-unavailable' } as const;
    const describeOperation = vi
      .fn<ClientProtocolClient['describe']>()
      .mockRejectedValueOnce(
        new ClientProtocolError({
          status: 429,
          code: 'RATE_LIMITED',
          message: 'request rate exceeds the listener limit',
          origin: 'daemon',
        }),
      )
      .mockResolvedValueOnce(answer);
    const operationId = OperationIdSchema.parse('identity.self.read');
    const result = await describePastTheListenerRateLimit({
      requestIdPrefix: 'describe-contract',
      operationId,
      clientForAttempt: (requestId) => {
        requestIds.push(requestId);
        return { describe: describeOperation };
      },
    });
    expect(result).toEqual(answer);
    expect(describeOperation.mock.calls).toEqual([[operationId], [operationId]]);
    expect(requestIds).toHaveLength(2);
    expect(new Set(requestIds).size).toBe(2);
  });

  it.each([
    { status: 401, code: 'AUTHENTICATION_REJECTED', origin: 'daemon' },
    { status: 401, code: 'RATE_LIMITED', origin: 'daemon' },
    { status: 429, code: 'AUTHENTICATION_REJECTED', origin: 'daemon' },
    { status: 429, code: 'RATE_LIMITED', origin: 'client' },
  ] as const)(
    'propagates a $origin $status $code describe failure on the first attempt',
    async (error) => {
      const refusal = new ClientProtocolError({ ...error, message: 'describe failed' });
      const describeOperation = vi
        .fn<ClientProtocolClient['describe']>()
        .mockRejectedValueOnce(refusal)
        .mockResolvedValueOnce({ kind: 'operation-unavailable' });
      await expect(
        describePastTheListenerRateLimit({
          requestIdPrefix: 'describe-contract',
          operationId: OperationIdSchema.parse('identity.self.read'),
          clientForAttempt: () => ({ describe: describeOperation }),
        }),
      ).rejects.toBe(refusal);
      expect(describeOperation).toHaveBeenCalledTimes(1);
    },
  );
});
