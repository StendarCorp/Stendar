import { readFileSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import type { AuthorityPersistenceAccess } from '@stendar/control/authority/assembly';
import { CONTROL_CHANGE_V2_TABLES } from '@stendar/control/authority/control-changes/assembly';
import { listActiveEmergencyGrants } from '@stendar/control/authority/emergency/assembly';
import { readActivePolicy } from '@stendar/control/authority/policy/assembly';
import { listStandingAuthorizationsForPrincipal } from '@stendar/control/authority/standing-authorizations/assembly';
import {
  NonHumanCredentialPrincipalContextSchema,
  OperationIdSchema,
} from '@stendar/control/contracts/domain-envelopes';
import { DEFAULT_WORKSPACE_ID, humanId } from '@stendar/control/identity';
import type { TransactionContext } from '@stendar/control/resources';
import { openSqliteProductDatabase } from '../../src/adapters/sqlite-product-database.js';
import type { ExchangeLifecycleInput } from '../../src/exchange-lifecycle/assembly.js';
import {
  authedClient,
  authenticateHuman,
  beginControlChangeDecision,
  cleanupCompositionHarness,
  decideControlChange,
  invokeOperation,
  invokeSecret,
  pinnedClient,
  recordOf,
  startInProcessDaemon,
  temporaryLayout,
  textField,
  type CompositionLayout,
  type DaemonEndpoints,
} from './composition-harness.js';
import { matching } from '../../../../tests/matchers.js';

afterEach(() => cleanupCompositionHarness());

const RELEASED_M2_OPERATION_DIGESTS = {
  'authority.control-change.create':
    'ffc4be5ed918ea8fefca3b67c4d795157f258efb277caffd48b9a95b033e4165',
  'authority.control-change.read':
    '15308239f1354a98f9313b7d4d4f1f439bc072f25db042c138c8aa5025cbee75',
  'authority.control-change.list':
    '5d02909858feb336b36fe18dd010884e4c7fbbf23d9d379a8793e8aca362d52c',
  'authority.control-change.withdraw':
    '8256acc03dd79c5f3c2ea0a5a48d634a4f3b06a2c9d60086d18f65e9b4cfc64f',
  'authority.decision.begin': 'be65968c9f4f51e0d66f7bdab079e3749c31ec2471ec85a0e09af117b8ab1254',
  'authority.decision.accept': '48c49e6db93e88627278cb4fb1d4297f86fbb5c7818867464981d7afc885de2d',
  'authority.decision.decline': '48c49e6db93e88627278cb4fb1d4297f86fbb5c7818867464981d7afc885de2d',
  'authority.routing.retry': 'bbb902ae94e8c7ae3b6d3a688a81fe1c521341b04c90f2d42c8f326e41bc0e11',
  'authority.routes.list': 'f270a2a93ff7687252b0a85f0bcbaebefd5ed4ce3a3aafd295e80ba59420924f',
  'authority.routes.history': '1f02dee1c51659cb461e94dbc42678967201d5c99823693ece2c3abe5b0acbce',
  'authority.routes.replace': '44027034ecc04e0a099f7efb7f41fbbb02920a9bbf285cdd2e0fc9b7dc3109a2',
  'authority.grants.read': '81e12713bb865fc4c609bc9115f23f833d850fa2f04ccc4cbf112ee1223db659',
  'authority.issuance-secret.reveal':
    'e8dd668e893400986b5bf6b76419338811eef0edcdc6238500b765d544cb2a66',
} as const;

const DECISION_OPERATION_DIGESTS = {
  'authority.decision.accept': 'd5e1a5fb7f1e1d0edbf1628122559f8f6f0b2c64069656ef88200ad76e568538',
  'authority.decision.decline': '9377bd728ca070d5772bb12fd1af9be6e04173ae63fa009f1579ad7250d7f577',
} as const;

type AuthorityOperationId = keyof typeof RELEASED_M2_OPERATION_DIGESTS;

const ROUTE_OPERATIONS: readonly AuthorityOperationId[] = [
  'authority.routes.list',
  'authority.routes.history',
  'authority.routes.replace',
];

const M3_REQUEST_OPERATIONS: readonly AuthorityOperationId[] = [
  'authority.control-change.create',
  'authority.control-change.read',
  'authority.control-change.list',
  'authority.control-change.withdraw',
  'authority.decision.begin',
  'authority.decision.accept',
  'authority.decision.decline',
  'authority.routing.retry',
];

const ordinary: ExchangeLifecycleInput = { lineagePosture: 'ordinary', executionBindings: [] };

type Human = Awaited<ReturnType<typeof authenticateHuman>>;

const policyDocument = (maximumWorstCaseNotional: string) => ({
  defaultDecision: 'approval_required',
  rules: [
    {
      kind: 'effect_rule',
      name: 'allow-small-orders',
      match: {
        effectTypes: { kind: 'list', values: ['exchange_order'] },
        accounts: { kind: 'any' },
        instruments: { kind: 'any' },
        sides: { kind: 'any' },
        executionPostures: { kind: 'any' },
      },
      result: 'allow',
      perActionLimit: { maximumWorstCaseNotional, onExceed: 'approval_required' },
    },
  ],
});

const standingDocument = (principalId: string) => ({
  subject: { principalKind: 'agent', principalId },
  workspaceId: DEFAULT_WORKSPACE_ID,
  effectType: 'exchange_order',
  accounts: { kind: 'any' },
  instruments: { kind: 'list', values: ['BTC-USD', 'ETH-USD'] },
  sides: { kind: 'any' },
  executionPostures: { kind: 'list', values: ['verification_fixture'] },
  executionBindings: { kind: 'any' },
  perActionNotional: { kind: 'bounded', amount: '100' },
  rollingNotional: { kind: 'bounded', amount: '1000', windowMilliseconds: 86_400_000 },
  rollingCount: { kind: 'unbounded' },
  expiry: { kind: 'no_expiry' },
  composition: { kind: 'standalone_only' },
  uncertainty: { kind: 'none' },
});

const resumeAuthority = {
  kind: 'grant_emergency_authority',
  capability: 'resume',
  scope: { kind: 'global' },
};

const secretShapedIssue = (path: readonly (string | number)[]) => ({
  revision: 'field-issue.v1',
  kind: 'field-issue',
  path,
  code: 'SECRET_MATERIAL_SHAPED',
  message: 'value looks like a credential, key, or recovery code',
});

const createInput = (label: string, proposal: unknown) => ({
  idempotencyKey: `idem-${label}`,
  callerRequestId: `caller-${label}`,
  proposal,
});

const createEnvelope = (label: string) => ({
  idempotencyKey: `idem-${label}`,
  requestId: `caller-${label}`,
});

const createAsHuman = (daemon: DaemonEndpoints, human: Human, label: string, proposal: unknown) =>
  invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    'authority.control-change.create',
    createInput(label, proposal),
    `create-${label}`,
    createEnvelope(label),
  );

const createAsAgent = (
  daemon: DaemonEndpoints,
  credentialSecret: string,
  label: string,
  proposal: unknown,
) =>
  invokeSecret(
    daemon,
    credentialSecret,
    'authority.control-change.create',
    createInput(label, proposal),
    createEnvelope(label),
  );

const acceptAsHuman = async (
  daemon: DaemonEndpoints,
  human: Human,
  label: string,
  proposal: unknown,
) => {
  const created = await createAsHuman(daemon, human, label, proposal);
  return {
    requestId: textField(recordOf(recordOf(created)?.output)?.request, 'id'),
    decided: await decideControlChange(daemon, human, created, 'accepted', label),
  };
};

const issueAgent = async (daemon: DaemonEndpoints, human: Human) => {
  const { decided } = await acceptAsHuman(daemon, human, 'issue-agent', {
    kind: 'issue_credential',
    principalKind: 'agent',
    displayName: 'Agent',
    scopes: ['audit:read'],
  });
  const credentialId = textField(recordOf(decided)?.output, 'credentialId');
  const revealed = await invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    'authority.issuance-secret.reveal',
    { credentialId },
    'reveal-agent',
  );
  const credentialSecret = textField(recordOf(revealed)?.output, 'secret');
  const self = await invokeSecret(daemon, credentialSecret, 'identity.self.read', {});
  const principalId = textField(recordOf(recordOf(self)?.output)?.principal, 'principalId');
  return { credentialId, credentialSecret, principalId };
};

const describedDigests = async (daemon: DaemonEndpoints, human: Human) => {
  const digests: Partial<Record<AuthorityOperationId, string>> = {};
  for (const operationId of Object.keys(RELEASED_M2_OPERATION_DIGESTS) as AuthorityOperationId[]) {
    const described = await authedClient(
      daemon,
      human.privateKey,
      human.session,
      Buffer.from('{}'),
      `describe-${operationId}`,
    ).describe(OperationIdSchema.parse(operationId));
    if (described.kind !== 'operation-described') {
      throw new Error(`${operationId} was not described: ${JSON.stringify(described)}`);
    }
    digests[operationId] = described.contract.contractDigest;
  }
  return digests;
};

const productDatabasePath = (layout: CompositionLayout): string =>
  path.join(layout.stateDirectory, 'product.sqlite');

const readRows = (layout: CompositionLayout, sql: string): readonly unknown[] => {
  const database = new Database(productDatabasePath(layout), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    return database.prepare(sql).all();
  } finally {
    database.close();
  }
};

const readState = <A>(
  layout: CompositionLayout,
  run: (context: TransactionContext, access: AuthorityPersistenceAccess) => A,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({
          databasePath: productDatabasePath(layout),
          busyTimeoutMs: 2_000,
        });
        if (resource.kind !== 'healthy') throw new Error('expected a healthy product database');
        const access: AuthorityPersistenceAccess = {
          queryRows: (context, sql, parameters) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) =>
            resource.writeTransaction(context).execute(sql, parameters),
        };
        return yield* resource.read((context) => Effect.sync(() => run(context, access)));
      }),
    ),
  );

describe('exchange lifecycle authority composition', () => {
  it('publishes the M3 create contract and the seven M3 request operation contracts and keeps every other authority digest at its M2 value', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...ordinary,
    });
    const human = await authenticateHuman(daemon, 'global');
    const digests = await describedDigests(daemon, human);
    for (const operationId of Object.keys(
      RELEASED_M2_OPERATION_DIGESTS,
    ) as AuthorityOperationId[]) {
      if (M3_REQUEST_OPERATIONS.includes(operationId)) {
        expect(digests[operationId]).toMatch(/^[a-f0-9]{64}$/u);
        expect(digests[operationId]).not.toBe(RELEASED_M2_OPERATION_DIGESTS[operationId]);
      } else {
        expect(digests[operationId]).toBe(RELEASED_M2_OPERATION_DIGESTS[operationId]);
      }
    }
    expect({
      'authority.decision.accept': digests['authority.decision.accept'],
      'authority.decision.decline': digests['authority.decision.decline'],
    }).toStrictEqual(DECISION_OPERATION_DIGESTS);
  }, 120_000);

  it('creates one active standing authorization for the agent with the requested document when the human accepts the request', async () => {
    const layout = temporaryLayout();
    const daemon = await startInProcessDaemon({ layout, ...ordinary });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human);
    const document = standingDocument(agent.principalId);
    const { requestId, decided } = await acceptAsHuman(daemon, human, 'standing', {
      kind: 'create_standing_authorization',
      document,
    });
    expect(decided).toMatchObject({
      kind: 'normalized-result',
      output: {
        kind: 'decided',
        outcome: 'accepted',
        request: {
          id: requestId,
          state: 'accepted',
          category: 'financial_authority',
          proposal: { kind: 'create_standing_authorization', document },
        },
      },
    });
    await daemon.stop();
    const listed = await readState(layout, (context, access) =>
      listStandingAuthorizationsForPrincipal(context, {
        access,
        principal: NonHumanCredentialPrincipalContextSchema.parse({
          kind: 'non-human-credential',
          principalId: agent.principalId,
          principalKind: 'agent',
          credentialId: agent.credentialId,
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          revocationVersion: 1,
          workspaceId: DEFAULT_WORKSPACE_ID,
          scopes: ['standing-authorizations:read'],
        }),
        now: Date.now(),
        beforeSequence: null,
        limit: 100,
      }),
    );
    expect(
      listed.grants.map((entry) => ({ status: entry.status, document: entry.document })),
    ).toEqual([{ status: 'active', document }]);
  }, 120_000);

  it('refuses an agent that invokes the human accept contract on its own pending standing authorization request, so the request stays pending and grants nothing', async () => {
    const layout = temporaryLayout();
    const daemon = await startInProcessDaemon({ layout, ...ordinary });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human);
    const created = await createAsAgent(daemon, agent.credentialSecret, 'self-grant', {
      kind: 'create_standing_authorization',
      document: standingDocument(agent.principalId),
    });
    const request = recordOf(recordOf(recordOf(created)?.output)?.request);
    const requestId = textField(request, 'id');
    const begun = recordOf(
      recordOf(await beginControlChangeDecision(daemon, human, created, 'self-grant'))?.output,
    );
    const humanAccept = await authedClient(
      daemon,
      human.privateKey,
      human.session,
      Buffer.from('{}'),
      'describe-accept-for-agent',
    ).describe(OperationIdSchema.parse('authority.decision.accept'));
    if (humanAccept.kind !== 'operation-described') {
      throw new Error(`accept was not described: ${JSON.stringify(humanAccept)}`);
    }
    const refused = await pinnedClient(daemon, {
      kind: 'non-human-credential',
      secret: agent.credentialSecret,
    }).invoke({
      operation: humanAccept.contract,
      input: {
        requestId,
        expectedRecordVersion: recordOf(request)?.recordVersion,
        expectedRevisionDigest: textField(request, 'revisionDigest'),
        expectedAssignmentVersion: recordOf(recordOf(request)?.assignment)?.version,
        sessionId: human.session.sessionId,
        challengeId: textField(begun, 'challengeId'),
        challenge: textField(begun, 'challenge'),
        signature: Buffer.alloc(64).toString('base64url'),
      },
    });
    expect(refused).toMatchObject({ kind: 'invocation-rejected', code: 'OPERATION_UNKNOWN' });
    await expect(
      invokeOperation(
        daemon,
        human.privateKey,
        human.session,
        'authority.control-change.read',
        { requestId },
        'read-self-grant',
      ),
    ).resolves.toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'visible', request: { id: requestId, state: 'pending' } },
    });
    await daemon.stop();
    const listed = await readState(layout, (context, access) =>
      listStandingAuthorizationsForPrincipal(context, {
        access,
        principal: NonHumanCredentialPrincipalContextSchema.parse({
          kind: 'non-human-credential',
          principalId: agent.principalId,
          principalKind: 'agent',
          credentialId: agent.credentialId,
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          revocationVersion: 1,
          workspaceId: DEFAULT_WORKSPACE_ID,
          scopes: ['standing-authorizations:read'],
        }),
        now: Date.now(),
        beforeSequence: null,
        limit: 100,
      }),
    );
    expect(listed.grants).toStrictEqual([]);
  }, 120_000);

  it('revokes the standing authorization the enrolled human lists through the production session', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...ordinary,
    });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human);
    const document = standingDocument(agent.principalId);
    await acceptAsHuman(daemon, human, 'standing-visible-revoke', {
      kind: 'create_standing_authorization',
      document,
    });

    const listed = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'authority.standing-authorization.list',
      {},
      'list-standing-before-revoke',
    );
    const grants = recordOf(recordOf(listed)?.output)?.grants;
    expect(listed).toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'listed' },
    });
    expect(grants).toEqual([
      matching.objectContaining({
        status: 'active',
        version: 1,
        document,
      }),
    ]);
    const id = textField(recordOf(Array.isArray(grants) ? grants[0] : undefined), 'id');

    const revoked = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'authority.standing-authorization.revoke',
      { id, expectedVersion: 1 },
      'revoke-listed-standing',
    );
    expect(revoked).toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'revoked', id, version: 2, status: 'revoked' },
    });

    await expect(
      invokeOperation(
        daemon,
        human.privateKey,
        human.session,
        'authority.standing-authorization.list',
        {},
        'list-standing-after-revoke',
      ),
    ).resolves.toMatchObject({
      kind: 'normalized-result',
      output: {
        kind: 'listed',
        grants: [{ id, version: 2, status: 'revoked', document }],
      },
    });
  }, 120_000);

  it('activates revision 2 with the proposed document on acceptance and returns action_stale for a later request that still expects revision 1', async () => {
    const layout = temporaryLayout();
    const daemon = await startInProcessDaemon({ layout, ...ordinary });
    const human = await authenticateHuman(daemon, 'global');
    const accepted = await acceptAsHuman(daemon, human, 'policy-first', {
      kind: 'change_policy',
      expectedRevision: 1,
      document: policyDocument('50'),
    });
    expect(accepted.decided).toMatchObject({
      kind: 'normalized-result',
      output: {
        kind: 'decided',
        outcome: 'accepted',
        request: { category: 'policy', state: 'accepted' },
      },
    });
    const stale = await acceptAsHuman(daemon, human, 'policy-second', {
      kind: 'change_policy',
      expectedRevision: 1,
      document: policyDocument('75'),
    });
    expect(stale.decided).toMatchObject({
      kind: 'normalized-result',
      output: {
        kind: 'action_stale',
        request: {
          id: stale.requestId,
          state: 'pending',
          proposal: { kind: 'change_policy', expectedRevision: 1 },
        },
      },
    });
    await daemon.stop();
    expect(
      await readState(layout, (context, access) => readActivePolicy(context, { access })),
    ).toEqual({ revision: 2, document: policyDocument('50') });
  }, 120_000);

  it('grants the accepting human one active resume authority at global scope', async () => {
    const layout = temporaryLayout();
    const daemon = await startInProcessDaemon({ layout, ...ordinary });
    const human = await authenticateHuman(daemon, 'global');
    const { requestId, decided } = await acceptAsHuman(
      daemon,
      human,
      'emergency-resume',
      resumeAuthority,
    );
    expect(decided).toMatchObject({
      kind: 'normalized-result',
      output: {
        kind: 'decided',
        outcome: 'accepted',
        request: { id: requestId, category: 'execution_controls', state: 'accepted' },
      },
    });
    await daemon.stop();
    const grants = await readState(layout, (context, access) =>
      listActiveEmergencyGrants(context, { access, holderHumanId: humanId(human.humanId) }),
    );
    expect(
      grants.map((read) => {
        if (read.kind !== 'read') throw new Error('expected a readable grant');
        const { fact: grant } = read;
        return {
          holderHumanId: grant.holderHumanId,
          capability: grant.capability,
          scope: grant.scope,
          acceptedRequestId: grant.acceptedRequestId,
          status: grant.status,
        };
      }),
    ).toEqual([
      {
        holderHumanId: human.humanId,
        capability: 'resume',
        scope: { kind: 'global' },
        acceptedRequestId: requestId,
        status: 'active',
      },
    ]);
  }, 120_000);

  it('reports to the assignee and not the requester, on the answer that creates a request and on the read of it, each active grant and each other pending request with its terms, and whether Stendar refuses the request while such a grant is active, as acceptance then does', async () => {
    const layout = temporaryLayout();
    const daemon = await startInProcessDaemon({ layout, ...ordinary });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human);
    const standing = {
      kind: 'create_standing_authorization',
      document: standingDocument(agent.principalId),
    };
    const credential = {
      kind: 'issue_credential',
      principalKind: 'agent',
      displayName: 'Agent',
      scopes: ['audit:read'],
    };
    await acceptAsHuman(daemon, human, 'standing-first', standing);
    await acceptAsHuman(daemon, human, 'emergency-first', resumeAuthority);
    const requestIdOf = (created: unknown) =>
      textField(recordOf(recordOf(created)?.output)?.request, 'id');
    const again = {
      credential: await createAsHuman(daemon, human, 'credential-again', credential),
      standing: await createAsAgent(daemon, agent.credentialSecret, 'standing-again', standing),
      emergency: await createAsHuman(daemon, human, 'emergency-again', resumeAuthority),
    };
    const credentialThird = requestIdOf(
      await createAsHuman(daemon, human, 'credential-third', credential),
    );
    const assigneeRead = (created: unknown) =>
      invokeOperation(
        daemon,
        human.privateKey,
        human.session,
        'authority.control-change.read',
        { requestId: requestIdOf(created) },
        `read-${requestIdOf(created)}`,
      );
    const read = {
      credential: await assigneeRead(again.credential),
      standing: await assigneeRead(again.standing),
      emergency: await assigneeRead(again.emergency),
    };
    const sameTermsOf = (visible: unknown) => recordOf(recordOf(visible)?.output)?.sameTerms;
    const reported = {
      credential: sameTermsOf(read.credential),
      standing: sameTermsOf(read.standing),
      emergency: sameTermsOf(read.emergency),
    };
    const onCreate = {
      credential: sameTermsOf(again.credential),
      standing: sameTermsOf(again.standing),
      emergency: sameTermsOf(again.emergency),
    };
    const requesterRead = await invokeSecret(
      daemon,
      agent.credentialSecret,
      'authority.control-change.read',
      { requestId: requestIdOf(again.standing) },
    );
    const acceptedKind = async (label: string, visible: unknown) =>
      recordOf(
        recordOf(await decideControlChange(daemon, human, visible, 'accepted', `accept-${label}`))
          ?.output,
      )?.kind;
    const accepted = {
      credential: await acceptedKind('credential', read.credential),
      standing: await acceptedKind('standing', read.standing),
      emergency: await acceptedKind('emergency', read.emergency),
    };
    await daemon.stop();
    const ids = (table: string) =>
      readRows(layout, `SELECT id FROM ${table} ORDER BY rowid`).map((row) => textField(row, 'id'));
    const standingGrants = ids('stendar_authority_standing_authorizations');
    const emergencyGrants = ids('stendar_authority_emergency_grants');

    expect([standingGrants.length, emergencyGrants.length]).toStrictEqual([1, 1]);
    expect(reported).toStrictEqual({
      credential: {
        active: [agent.credentialId],
        pending: [credentialThird],
        refusesWhileActive: false,
      },
      standing: { active: standingGrants, pending: [], refusesWhileActive: true },
      emergency: { active: emergencyGrants, pending: [], refusesWhileActive: true },
    });
    expect(onCreate).toStrictEqual({
      credential: {
        active: [agent.credentialId],
        pending: [],
        refusesWhileActive: false,
      },
      standing: null,
      emergency: { active: emergencyGrants, pending: [], refusesWhileActive: true },
    });
    expect(requesterRead).toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'visible', prompt: null, sameTerms: null },
    });
    expect(accepted).toStrictEqual({
      credential: 'decided',
      standing: 'action_stale',
      emergency: 'action_stale',
    });
  }, 120_000);

  it('names the active grant with proposed standing-authorization terms to the human session in a same-terms preview that creates no request, and names none to an agent', async () => {
    const layout = temporaryLayout();
    const daemon = await startInProcessDaemon({ layout, ...ordinary });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human);
    const document = standingDocument(agent.principalId);
    await acceptAsHuman(daemon, human, 'standing-active', {
      kind: 'create_standing_authorization',
      document,
    });
    const listRequests = async (label: string) => {
      const listed = await invokeOperation(
        daemon,
        human.privateKey,
        human.session,
        'authority.control-change.list',
        {},
        `list-${label}`,
      );
      const requests = recordOf(recordOf(listed)?.output)?.requests;
      if (!Array.isArray(requests)) throw new Error('expected a listed page of requests');
      return requests.map((request) => textField(recordOf(request), 'id'));
    };
    const before = await listRequests('before-preview');
    const grants = recordOf(
      recordOf(
        await invokeOperation(
          daemon,
          human.privateKey,
          human.session,
          'authority.standing-authorization.list',
          {},
          'list-grants-for-preview',
        ),
      )?.output,
    )?.grants;
    if (!Array.isArray(grants)) throw new Error('expected a listed page of grants');
    expect(grants).toHaveLength(1);

    const previewed = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'authority.control-change.same-terms',
      { proposal: { kind: 'create_standing_authorization', document } },
      'preview-standing-same-terms',
    );
    const asAgent = await invokeSecret(
      daemon,
      agent.credentialSecret,
      'authority.control-change.same-terms',
      { proposal: { kind: 'create_standing_authorization', document } },
    );

    expect(previewed).toMatchObject({
      kind: 'normalized-result',
      output: {
        kind: 'previewed',
        sameTerms: {
          active: grants.map((grant) => textField(recordOf(grant), 'id')),
          pending: [],
          refusesWhileActive: true,
        },
      },
    });
    expect(asAgent).toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'previewed', sameTerms: null },
    });
    expect(await listRequests('after-preview')).toStrictEqual(before);
  }, 120_000);

  it('rejects an agent emergency authority request and an agent standing authorization for another principal as invalid requests', async () => {
    const layout = temporaryLayout();
    const daemon = await startInProcessDaemon({ layout, ...ordinary });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human);
    const emergency = await createAsAgent(
      daemon,
      agent.credentialSecret,
      'agent-emergency',
      resumeAuthority,
    );
    const standing = await createAsAgent(daemon, agent.credentialSecret, 'agent-standing', {
      kind: 'create_standing_authorization',
      document: standingDocument('another-agent'),
    });
    for (const result of [emergency, standing]) {
      expect(result).toMatchObject({
        kind: 'normalized-result',
        output: { kind: 'rejected', reason: 'invalid-request' },
      });
    }
    await daemon.stop();
    expect(
      readRows(layout, `SELECT kind FROM ${CONTROL_CHANGE_V2_TABLES.requests} ORDER BY rowid`),
    ).toStrictEqual([{ kind: 'issue_credential' }]);
  }, 120_000);

  it('names proposal.displayName in the create rejection for an ordinary name that matches the recovery-code shape and keeps that name out of the response and the daemon log', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout(), ...ordinary });
    const human = await authenticateHuman(daemon, 'global');
    const displayName = 'MarketDataSyncAgent2';
    const created = await createAsHuman(daemon, human, 'market-data-agent', {
      kind: 'issue_credential',
      principalKind: 'agent',
      displayName,
      scopes: ['audit:read'],
    });
    expect(created).toMatchObject({
      kind: 'normalized-result',
      output: {
        kind: 'rejected',
        reason: 'invalid-request',
        fieldIssues: [secretShapedIssue(['proposal', 'displayName'])],
      },
    });
    await daemon.stop();
    expect(JSON.stringify(created)).not.toContain(displayName);
    expect(daemon.logLines().join('\n')).not.toContain(displayName);
  }, 120_000);

  it('names the literal nested path of a grouped recovery code inside a standing authorization proposal', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout(), ...ordinary });
    const human = await authenticateHuman(daemon, 'global');
    const recoveryCode = '0123-4567-89AB-CDEF-GHJK';
    const created = await createAsHuman(daemon, human, 'nested-recovery-code', {
      kind: 'create_standing_authorization',
      document: standingDocument(recoveryCode),
    });
    expect(created).toMatchObject({
      kind: 'normalized-result',
      output: {
        kind: 'rejected',
        reason: 'invalid-request',
        fieldIssues: [secretShapedIssue(['proposal', 'document', 'subject', 'principalId'])],
      },
    });
    expect(JSON.stringify(created)).not.toContain(recoveryCode);
  }, 120_000);

  it('carries each new kind consequence text and its category as the authority requested in the decision prompt', async () => {
    const daemon = await startInProcessDaemon({
      layout: temporaryLayout(),
      ...ordinary,
    });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human);
    const kinds = [
      {
        label: 'prompt-standing',
        proposal: {
          kind: 'create_standing_authorization',
          document: standingDocument(agent.principalId),
        },
      },
      {
        label: 'prompt-policy',
        proposal: { kind: 'change_policy', expectedRevision: 1, document: policyDocument('50') },
      },
      { label: 'prompt-emergency', proposal: resumeAuthority },
    ];
    const prompts = [];
    for (const { label, proposal } of kinds) {
      const created = await createAsHuman(daemon, human, label, proposal);
      const begun = await beginControlChangeDecision(daemon, human, created, label);
      const prompt = recordOf(recordOf(recordOf(begun)?.output)?.prompt);
      prompts.push({
        requestKind: prompt?.requestKind,
        authorityRequested: prompt?.authorityRequested,
        consequences: prompt?.consequences,
        material: prompt?.material,
      });
    }
    expect(prompts).toStrictEqual([
      {
        requestKind: 'create_standing_authorization',
        authorityRequested: 'financial_authority',
        consequences:
          'Accepting creates the standing authorization exactly as shown. It applies only to proposals made after acceptance. Rejecting creates nothing.',
        material: kinds[0]?.proposal,
      },
      {
        requestKind: 'change_policy',
        authorityRequested: 'policy',
        consequences:
          'Accepting replaces the active policy with the shown revision when the expected revision still matches. Rejecting leaves policy unchanged.',
        material: kinds[1]?.proposal,
      },
      {
        requestKind: 'grant_emergency_authority',
        authorityRequested: 'execution_controls',
        consequences:
          'Accepting grants the requesting human the shown emergency capability at the shown scope. Rejecting grants nothing.',
        material: kinds[2]?.proposal,
      },
    ]);
  }, 120_000);

  it('lets the default workspace human read and export a record of each accepted standing authorization, policy revision, and emergency grant while each decision record stays at the authority scope beside its workspace copy', async () => {
    const layout = temporaryLayout();
    const daemon = await startInProcessDaemon({ layout, ...ordinary });
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human);
    const standing = await acceptAsHuman(daemon, human, 'audit-standing', {
      kind: 'create_standing_authorization',
      document: standingDocument(agent.principalId),
    });
    const policy = await acceptAsHuman(daemon, human, 'audit-policy', {
      kind: 'change_policy',
      expectedRevision: 1,
      document: policyDocument('50'),
    });
    const emergency = await acceptAsHuman(daemon, human, 'audit-emergency', resumeAuthority);
    const grantEvents = [
      'authority.standing-authorization.create',
      'authority.policy-revision.create',
      'authority.emergency.grant',
    ];

    const read = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'audit.read',
      { limit: 50 },
      'grant-audit-read',
    );
    expect(read).toMatchObject({ kind: 'normalized-result', output: { accepted: true } });
    const readRecords = recordOf(recordOf(read)?.output)?.records;
    expect(
      (Array.isArray(readRecords) ? readRecords : [])
        .map(recordOf)
        .filter((record) => grantEvents.includes(String(record?.eventType)))
        .map((record) => ({
          eventType: record?.eventType,
          scope: record?.scope,
          actorId: record?.actorId,
        })),
    ).toStrictEqual(
      grantEvents.map((eventType) => ({
        eventType,
        scope: DEFAULT_WORKSPACE_ID,
        actorId: human.humanId,
      })),
    );

    const exported = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'audit.export',
      {},
      'grant-audit-export',
    );
    const exportFile = textField(recordOf(exported)?.output, 'exportFileReference');
    const exportedLines = readFileSync(
      path.join(layout.stateDirectory, 'audit-exports', exportFile),
      'utf8',
    )
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line): unknown => JSON.parse(line))
      .map(recordOf);
    expect(
      exportedLines
        .filter((line) => grantEvents.includes(String(line?.eventType)))
        .map((line) => ({
          eventType: line?.eventType,
          scope: line?.scope,
          requestId: recordOf(line?.evidence)?.requestId,
        })),
    ).toStrictEqual(
      [
        { requestId: standing.requestId, eventType: grantEvents[0] },
        { requestId: policy.requestId, eventType: grantEvents[1] },
        { requestId: emergency.requestId, eventType: grantEvents[2] },
      ].map((expected) => ({ ...expected, scope: DEFAULT_WORKSPACE_ID })),
    );

    await daemon.stop();
    const acceptedIds = [standing.requestId, policy.requestId, emergency.requestId];
    expect(
      readRows(
        layout,
        "SELECT scope, evidence_json FROM stendar_audit_records WHERE event_type = 'authority.control-change.decide' ORDER BY ordinal",
      )
        .map((row) => ({
          scope: textField(row, 'scope'),
          requestId: recordOf(JSON.parse(textField(row, 'evidence_json')))?.requestId,
        }))
        .filter((row) => acceptedIds.includes(String(row.requestId))),
    ).toStrictEqual(
      acceptedIds.flatMap((requestId) => [
        { scope: 'authority', requestId },
        { scope: DEFAULT_WORKSPACE_ID, requestId },
      ]),
    );
  }, 120_000);
});

describe('exchange lifecycle authority routes', () => {
  it('keeps every route operation at its released M2 digest and rejects an account route replace as an unsupported selector', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout() });
    const human = await authenticateHuman(daemon, 'global');
    const digests = await describedDigests(daemon, human);
    expect(ROUTE_OPERATIONS.map((operationId) => digests[operationId])).toStrictEqual(
      ROUTE_OPERATIONS.map((operationId) => RELEASED_M2_OPERATION_DIGESTS[operationId]),
    );
    const replaced = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'authority.routes.replace',
      {
        selector: { kind: 'account', accountId: 'account-1' },
        expectedRevision: null,
        primaryHumanId: human.humanId,
        fallback: { kind: 'none' },
        challengeId: 'challenge-account-route',
        signature: 'c2lnbmF0dXJl',
      },
      'replace-account-route',
    );
    expect(replaced).toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'unsupported-selector', selectorKind: 'account' },
    });
  }, 120_000);
});
