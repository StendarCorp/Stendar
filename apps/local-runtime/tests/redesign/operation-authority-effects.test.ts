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
import {
  outcomesByKind,
  DISPATCHER_INVOCATION_REJECTION_CODES,
  OperationContractBoundarySchema,
  defineOperation,
  grantsReversedBy,
  reversedBy,
  reversedBySelf,
  type OperationContract,
} from '@stendar/control/contracts';
import {
  assessOperationAvailability,
  makeOperationRegistry,
  type CapabilityActivationRecord,
} from '@stendar/control/contracts/assembly';
import {
  HumanSessionPrincipalContextSchema,
  OperationIdSchema,
} from '@stendar/control/contracts/domain-envelopes';
import { DAEMON_CLIENT_PROTOCOL_LIMITS } from '../../src/composition/daemon.js';
import { GRANT_COMMIT_WRITES, GRANT_SETTLEMENT_WRITES } from './grant-commit-writes.js';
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
    access: z
      .object({
        audience: declared.access.shape.audience,
        ownerDecisionThrough: z
          .object({ association: z.literal('unrestricted') })
          .loose()
          .optional(),
      })
      .loose(),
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
  if (
    authority === 'grants' &&
    contract.access.audience !== 'human' &&
    contract.access.ownerDecisionThrough === undefined
  ) {
    return 'only a human-audience operation, or one the owner decides through an unrestricted link, may declare grants';
  }
  return undefined;
};

const violationsOf = (operationId: string, candidate: unknown): readonly string[] => {
  const parsed = ClassifiedContractSchema.safeParse(candidate);
  if (!parsed.success) return [`${operationId}: no valid authority effect`];
  const violation = ruleViolation(parsed.data);
  return violation === undefined ? [] : [`${operationId}: ${violation}`];
};

const ReversibleContractSchema = z
  .object({
    authorityEffect: declared.authorityEffect,
    access: z
      .object({
        audience: declared.access.shape.audience,
        principalClass: declared.access.shape.principalClass,
        requiredScopes: z.array(z.string()),
      })
      .loose(),
  })
  .loose();

interface HumanView {
  readonly operationId: string;
  readonly artifact: unknown;
  readonly availability: string;
}

const humanCannotCall = (access: z.infer<typeof ReversibleContractSchema>['access']): boolean =>
  access.audience === 'non-human' || access.principalClass === 'agent-or-automation';

const reversalViolations = (operations: readonly HumanView[]): readonly string[] => {
  const parsed = operations.map((operation) => ({
    ...operation,
    contract: ReversibleContractSchema.safeParse(operation.artifact),
  }));
  const unreadable = parsed.flatMap(({ operationId, contract }) =>
    contract.success ? [] : [`${operationId}: no readable authority effect and access`],
  );
  const byId = new Map(
    parsed.flatMap(({ contract, ...operation }) =>
      contract.success ? [[operation.operationId, { ...operation, contract: contract.data }]] : [],
    ),
  );
  return [
    ...unreadable,
    ...[...byId.values()].flatMap((grant) => {
      if (grant.contract.authorityEffect.kind !== 'grants') return [];
      return grant.contract.authorityEffect.reversals.flatMap((reversal) => {
        if (reversal.kind === 'self') return [];
        const named = `${grant.operationId}: reversal ${reversal.operationId}`;
        const target = byId.get(reversal.operationId);
        if (target === undefined) return [`${named} is not an operation`];
        if (target.contract.authorityEffect.kind !== 'reduces') {
          return [`${named} does not reduce authority`];
        }
        if (humanCannotCall(target.contract.access))
          return [`${named} cannot be called by a human`];
        const extraScopes = target.contract.access.requiredScopes.filter(
          (scope) => !grant.contract.access.requiredScopes.includes(scope),
        );
        if (extraScopes.length > 0) {
          return [`${named} requires scopes the grant does not: ${extraScopes.join(', ')}`];
        }
        if (grant.availability === 'available' && target.availability !== 'available') {
          return [`${named} is ${target.availability} while the grant is available`];
        }
        return [];
      });
    }),
  ];
};

const constructedHuman = HumanSessionPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human_01',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime_01',
  sessionId: 'session_01',
  authenticatedAt: '2026-09-24T00:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'workspace_01',
  scopes: ['fixture:write'],
});

const constructedContract = (input: {
  readonly operationId: string;
  readonly authorityEffect: OperationContract['authorityEffect'];
  readonly audience?: OperationContract['access']['audience'];
  readonly requiredScopes?: readonly string[];
  readonly capabilityFamily?: string;
}): OperationContract => ({
  operationId: OperationIdSchema.parse(input.operationId),
  owner: 'control.fixture',
  contractVersion: 1,
  input: z.object({}).strict(),
  output: z.object({ kind: z.literal('done') }).strict(),
  sharedEnvelopeRevisions: ['operation-reference.v1'],
  compatibility: { kind: 'exact' },
  execution: { kind: 'immediate' },
  resultOutcomes: outcomesByKind({ done: 'succeeded' }),
  stateEffect: { kind: 'mutation' },
  authorityEffect: input.authorityEffect,
  access: {
    audience: input.audience ?? 'human',
    principalClass: input.audience === 'non-human' ? 'agent-or-automation' : 'verified',
    requiredScopes: [...(input.requiredScopes ?? [])],
    presence: 'none',
    disclosureProfile: `${input.operationId}.result`,
    sizeBounds: { inputBytes: 1024, outputBytes: 1024 },
  },
  lifecycle: {
    recovery: { kind: 'not-applicable' },
    wait: { kind: 'not-applicable' },
    pagination: { kind: 'not-applicable' },
    freshness: { kind: 'not-applicable' },
    cancellationRequest: { kind: 'not-applicable' },
    stableInvocationRejectionCodes: [...DISPATCHER_INVOCATION_REJECTION_CODES],
  },
  ...(input.capabilityFamily === undefined ? {} : { capabilityFamily: input.capabilityFamily }),
});

const constructedRegistryViews = (
  contracts: readonly OperationContract[],
  activations: readonly CapabilityActivationRecord[] = [],
): readonly HumanView[] => {
  const registry = makeOperationRegistry(
    contracts.map((contract) =>
      defineOperation({ contract, handler: () => Promise.resolve({ kind: 'done' }) }),
    ),
  );
  return registry.snapshot.operations.flatMap(({ operationId }) => {
    const definition = registry.resolve(operationId);
    const published = registry.describe(operationId);
    if (definition === undefined || published === undefined) return [];
    return [
      {
        operationId,
        artifact: published.artifact,
        availability: assessOperationAvailability(
          constructedHuman,
          definition.contract,
          activations,
        ).kind,
      },
    ];
  });
};

const fixtureGrant = (
  reversal: ReturnType<typeof reversedBy>,
  family?: string,
): OperationContract =>
  constructedContract({
    operationId: 'fixture.authority.raise',
    authorityEffect: grantsReversedBy(reversal),
    requiredScopes: ['fixture:write'],
    ...(family === undefined ? {} : { capabilityFamily: family }),
  });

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
    readonly availability: string;
  }[] = [];
  for (const operationId of discovered) {
    const result = await describePastTheListenerRateLimit({
      requestIdPrefix: `${label}-describe-${operationId}`,
      operationId: OperationIdSchema.parse(operationId),
      clientForAttempt: agentOnly.includes(operationId) ? () => agent : humanClient,
    });
    if (result.kind === 'operation-described') {
      described.push({
        operationId,
        contract: result.contract,
        artifact: result.artifact,
        availability: result.availability,
      });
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

describe('grant commit evidence', () => {
  it('every production operation that grants authority commits, and settles any later write, through a program whose input requires the owner decision the dispatcher admitted, and no other operation is listed', async () => {
    const { described, coverageViolations } = await describedProductionOperations('grant-writes');
    const granting = described
      .filter(
        ({ artifact }) =>
          ClassifiedContractSchema.parse(artifact).authorityEffect.kind === 'grants',
      )
      .map(({ operationId }) => operationId)
      .sort();
    expect(coverageViolations).toEqual([]);
    expect(granting).toEqual(Object.keys(GRANT_COMMIT_WRITES).sort());
    expect(Object.keys(GRANT_SETTLEMENT_WRITES).filter((id) => !granting.includes(id))).toEqual([]);
  }, 180_000);
});

describe('grant reversals', () => {
  it('every operation that grants authority names reversals that exist, reduce authority, need no scope the grant does not, and that the human can call whenever the human can call the grant', async () => {
    const { described, coverageViolations } = await describedProductionOperations('reversals');
    expect([...coverageViolations, ...reversalViolations(described)]).toEqual([]);
  }, 180_000);

  it('accepts a grant whose reversal reduces authority in the same capability family, and a grant that reverses itself', () => {
    const views = constructedRegistryViews([
      fixtureGrant(reversedBy('fixture.authority.lower'), 'fixture'),
      constructedContract({
        operationId: 'fixture.authority.lower',
        authorityEffect: { kind: 'reduces' },
        capabilityFamily: 'fixture',
      }),
      constructedContract({
        operationId: 'fixture.setting.set',
        authorityEffect: grantsReversedBy(reversedBySelf),
      }),
    ]);
    expect(reversalViolations(views)).toEqual([]);
  });

  it.each([
    {
      case: 'a reversal that is not an operation',
      reversal: constructedContract({
        operationId: 'fixture.authority.other',
        authorityEffect: { kind: 'reduces' },
      }),
      violation: 'fixture.authority.raise: reversal fixture.authority.lower is not an operation',
    },
    {
      case: 'a reversal that does not reduce authority',
      reversal: constructedContract({
        operationId: 'fixture.authority.lower',
        authorityEffect: { kind: 'neither' },
      }),
      violation:
        'fixture.authority.raise: reversal fixture.authority.lower does not reduce authority',
    },
    {
      case: 'a reversal only an agent or automation can call',
      reversal: constructedContract({
        operationId: 'fixture.authority.lower',
        authorityEffect: { kind: 'reduces' },
        audience: 'non-human',
      }),
      violation:
        'fixture.authority.raise: reversal fixture.authority.lower cannot be called by a human',
    },
    {
      case: 'a reversal that needs a scope the grant does not',
      reversal: constructedContract({
        operationId: 'fixture.authority.lower',
        authorityEffect: { kind: 'reduces' },
        requiredScopes: ['fixture:write', 'fixture:admin'],
      }),
      violation:
        'fixture.authority.raise: reversal fixture.authority.lower requires scopes the grant does not: fixture:admin',
    },
  ])('reports $case', ({ reversal, violation }) => {
    const views = constructedRegistryViews([
      fixtureGrant(reversedBy('fixture.authority.lower')),
      reversal,
    ]);
    expect(reversalViolations(views)).toEqual([violation]);
  });

  it('reports a reversal whose capability family is unavailable while the grant is available', () => {
    const views = constructedRegistryViews(
      [
        fixtureGrant(reversedBy('fixture.authority.lower'), 'fixture'),
        constructedContract({
          operationId: 'fixture.authority.lower',
          authorityEffect: { kind: 'reduces' },
          capabilityFamily: 'fixture-revocation',
        }),
      ],
      [
        { family: 'fixture', status: 'active', restoringUnit: null },
        { family: 'fixture-revocation', status: 'unavailable', restoringUnit: 'M9' },
      ],
    );
    expect(reversalViolations(views)).toEqual([
      'fixture.authority.raise: reversal fixture.authority.lower is unavailable while the grant is available',
    ]);
  });

  it('reports a described operation whose artifact names a grant without reversals instead of skipping it', () => {
    expect(
      reversalViolations([
        {
          operationId: 'fixture.authority.raise',
          artifact: {
            authorityEffect: { kind: 'grants' },
            access: { audience: 'human', principalClass: 'human-session', requiredScopes: [] },
          },
          availability: 'available',
        },
      ]),
    ).toEqual(['fixture.authority.raise: no readable authority effect and access']);
  });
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
