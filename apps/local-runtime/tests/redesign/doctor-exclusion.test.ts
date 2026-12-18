import { hostname, tmpdir, userInfo } from 'node:os';
import { Effect } from 'effect';
import { ExecutionUncertain } from '@stendar/control/actions';
import { LIFECYCLE_CAPABILITY_ACTIVATION } from '@stendar/control/lifecycle';
import { afterEach, describe, expect, it } from 'vitest';
import {
  authenticateHuman,
  cleanupCompositionHarness,
  decideControlChange,
  invokeOperation,
  invokeSecret,
  recordOf,
  secret,
  startInProcessDaemon,
  temporaryLayout,
  textField,
  type DaemonEndpoints,
} from './composition-harness.js';
import {
  connectFixture,
  fixtureCoinbase,
  portfolioFor,
  coinbaseConnectorId,
  waitFor,
} from './doctor-connection-fixture.js';
import { recordingVenue } from './exchange-lifecycle-venue.js';
import {
  approveProposal,
  createIssuance,
  planAndPropose,
  issueAgent,
  M3_AGENT_SCOPES,
  type Human,
} from './exchange-lifecycle-flow.js';
import { matching } from '../../../../tests/matchers.js';

afterEach(() => cleanupCompositionHarness());

const seeds = {
  agentName: 'quokka-seed-agent-4417',
  userName: 'jdoe-wombat-seed-user',
  policyLabel: 'wombat-seed-label-8812',
  policyAmount: '7319.41',
  perActionAmount: '6620.17',
  rollingAmount: '88231.09',
  accountId: 'acct-seed-55913',
  instrument: 'QZX-USD',
  connectionLabel: 'numbat-seed-connection-3307',
  keyName: 'organizations/org-numbat-seed/apiKeys/key-numbat-6402',
  balance: '58213.0937',
  waitingLabel: 'pending-armadillo-8940',
};

const capabilityFamilies: ReadonlySet<string> = new Set(
  LIFECYCLE_CAPABILITY_ACTIVATION.map(({ family }) => family),
);

const hostIdentityLocations = (input: {
  readonly output: unknown;
  readonly identity: string;
  readonly knownSelfStop?: string;
}) => {
  const locations: string[] = [];
  const visit = (value: unknown, path: string): void => {
    if (typeof value === 'string') {
      if (value.includes(input.identity)) locations.push(path);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((entry, index) => visit(entry, `${path}[${index}]`));
      return;
    }
    const fields = recordOf(value);
    for (const [field, entry] of Object.entries(fields ?? {})) {
      const location = path === '' ? field : `${path}.${field}`;
      if (location === 'view' && (entry === 'human' || entry === 'agent')) continue;
      if (
        /^parts\[\d+\]$/.test(path) &&
        fields?.kind === 'capability_family' &&
        field === 'subjectId' &&
        typeof entry === 'string' &&
        capabilityFamilies.has(entry)
      ) {
        continue;
      }
      if (
        fields?.kind === 'emergency_stop' &&
        input.knownSelfStop !== undefined &&
        fields.subjectId === input.knownSelfStop &&
        fields.cause === 'stop_by_agent' &&
        (field === 'subjectId' ||
          field === 'cause' ||
          (field === 'step' &&
            entry ===
              `Run \`stendar emergency resume --scope ${input.knownSelfStop}\` when you want work to continue.`))
      )
        continue;
      visit(entry, location);
    }
  };
  visit(input.output, '');
  return locations;
};

const principalIdOf = async (daemon: DaemonEndpoints, credentialSecret: string) =>
  textField(
    recordOf(
      recordOf(await invokeSecret(daemon, credentialSecret, 'identity.self.read', {}))?.output,
    )?.principal,
    'principalId',
  );

const acceptProposal = async (
  daemon: DaemonEndpoints,
  human: Human,
  label: string,
  proposal: unknown,
) => {
  const created = await invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    'authority.control-change.create',
    { idempotencyKey: `idem-${label}`, callerRequestId: `caller-${label}`, proposal },
    `create-${label}`,
    { idempotencyKey: `idem-${label}`, requestId: `caller-${label}` },
  );
  const decided = await decideControlChange(daemon, human, created, 'accepted', label);
  expect(decided).toMatchObject({ output: { kind: 'decided', outcome: 'accepted' } });
};

const seedInstallation = async (daemon: DaemonEndpoints, human: Human) => {
  const agent = await issueAgent(daemon, human, seeds.agentName, [
    ...M3_AGENT_SCOPES,
    'connections:read',
  ]);
  const user = await issueAgent(daemon, human, seeds.userName, ['audit:read']);
  const principalId = await principalIdOf(daemon, agent.credentialSecret);
  await acceptProposal(daemon, human, 'seed-policy', {
    kind: 'change_policy',
    expectedRevision: 1,
    document: {
      defaultDecision: 'approval_required',
      rules: [
        {
          kind: 'effect_rule',
          name: seeds.policyLabel,
          match: {
            effectTypes: { kind: 'list', values: ['exchange_order'] },
            accounts: { kind: 'list', values: [seeds.accountId] },
            instruments: { kind: 'list', values: [seeds.instrument] },
            sides: { kind: 'any' },
            executionPostures: { kind: 'any' },
          },
          result: 'allow',
          perActionLimit: {
            maximumWorstCaseNotional: seeds.policyAmount,
            onExceed: 'approval_required',
          },
        },
      ],
    },
  });
  await acceptProposal(daemon, human, 'seed-standing', {
    kind: 'create_standing_authorization',
    document: {
      subject: { principalKind: 'agent', principalId },
      workspaceId: 'default',
      effectType: 'exchange_order',
      accounts: { kind: 'list', values: [seeds.accountId] },
      instruments: { kind: 'list', values: [seeds.instrument] },
      sides: { kind: 'any' },
      executionPostures: { kind: 'list', values: ['verification_fixture'] },
      executionBindings: { kind: 'any' },
      perActionNotional: { kind: 'bounded', amount: seeds.perActionAmount },
      rollingNotional: {
        kind: 'bounded',
        amount: seeds.rollingAmount,
        windowMilliseconds: 86_400_000,
      },
      rollingCount: { kind: 'unbounded' },
      expiry: { kind: 'no_expiry' },
      composition: { kind: 'standalone_only' },
      uncertainty: { kind: 'none' },
    },
  });
  return { agent, user };
};

const seedEmergencyStops = async (
  daemon: DaemonEndpoints,
  human: Human,
  userCredentialSecret: string,
) => {
  const scope = { kind: 'connector', bindingId: 'shared-stop-binding' };
  await acceptProposal(daemon, human, 'seed-stop-grant', {
    kind: 'grant_emergency_authority',
    capability: 'stop',
    scope,
  });
  const stopped = await invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    'authority.emergency.stop',
    { idempotencyKey: 'idem-seed-stop', callerRequestId: 'caller-seed-stop', scope },
    'seed-stop',
    { idempotencyKey: 'idem-seed-stop', requestId: 'caller-seed-stop' },
  );
  expect(stopped).toMatchObject({ output: { kind: 'stopped' } });
  const userPrincipalId = await principalIdOf(daemon, userCredentialSecret);
  const selfStopped = await invokeSecret(
    daemon,
    userCredentialSecret,
    'authority.emergency.stop',
    {
      idempotencyKey: 'idem-seed-self-stop',
      callerRequestId: 'caller-seed-self-stop',
      scope: { kind: 'self', principalKind: 'agent', principalId: userPrincipalId },
    },
    { idempotencyKey: 'idem-seed-self-stop', requestId: 'caller-seed-self-stop' },
  );
  expect(selfStopped).toMatchObject({ output: { kind: 'stopped' } });
  return userPrincipalId;
};

describe('doctor exclusion list', () => {
  it.each([
    { field: 'subjectLabel', value: 'agent-interfaces' },
    { field: 'subjectId', value: 'unapproved-agent-subject' },
    { field: 'step', value: 'Review this report with agent.' },
  ])(
    'detects host identity in $field outside its fixed protocol vocabulary',
    ({ field, value }) => {
      const output = {
        view: 'agent',
        parts: [
          {
            kind: 'capability_family',
            subjectId: 'agent-interfaces',
            [field]: value,
          },
        ],
      };
      expect(hostIdentityLocations({ output, identity: 'agent' })).toEqual([`parts[0].${field}`]);
    },
  );

  it('keeps seeded user, credential, agent, connection, and key names, labels, account and portfolio identifiers, amounts and balances, the host name, secrets, filesystem paths, and who placed an emergency stop out of both views, and keeps the self-stop of another agent out of the agent view', async () => {
    const layout = temporaryLayout();
    const daemon = await startInProcessDaemon({
      layout,
      ...recordingVenue([], {
        submit: () => Effect.fail(new ExecutionUncertain({ reason: 'response lost' })),
      }),
      verificationTransports: new Map([[coinbaseConnectorId, fixtureCoinbase(seeds.balance)]]),
    });
    const human = await authenticateHuman(daemon, 'global');
    const { agent, user } = await seedInstallation(daemon, human);
    const connectionId = await connectFixture({
      daemon,
      human,
      keyName: seeds.keyName,
      label: seeds.connectionLabel,
    });
    let attempt = 0;
    await waitFor(async () => {
      attempt += 1;
      const parts = recordOf(
        recordOf(
          await invokeOperation(
            daemon,
            human.privateKey,
            human.session,
            'doctor.read',
            {},
            `doctor-exclusion-wait-${String(attempt)}`,
          ),
        )?.output,
      )?.parts;
      return (
        Array.isArray(parts) && parts.some((part) => recordOf(part)?.cause === 'connection_healthy')
      );
    }, 'the seeded connection was never observed');
    const action = await planAndPropose(daemon, agent.credentialSecret, 'seed-action');
    await approveProposal(daemon, human, action.actionId);
    await waitFor(async () => {
      const result = await invokeSecret(daemon, agent.credentialSecret, 'action.read', {
        actionId: action.actionId,
      });
      return (
        recordOf(recordOf(recordOf(result)?.output)?.action)?.state === 'reconciliation_required'
      );
    }, 'the seeded action never reached reconciliation');
    const waiting = await createIssuance(daemon, human, seeds.waitingLabel, ['audit:read']);
    const requestId = textField(recordOf(recordOf(waiting)?.output)?.request, 'id');
    const userPrincipalId = await seedEmergencyStops(daemon, human, user.credentialSecret);

    const humanView = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'doctor.read',
      {},
      'doctor-human-exclusion',
    );
    const agentView = await invokeSecret(daemon, agent.credentialSecret, 'doctor.read', {});

    const excluded = [
      ...Object.values(seeds),
      action.actionId,
      action.idempotencyKey,
      'acct_1',
      '1.05',
      requestId,
      agent.credentialId,
      await principalIdOf(daemon, agent.credentialSecret),
      hostname(),
      secret,
      agent.credentialSecret,
      portfolioFor(seeds.keyName),
      layout.root,
      layout.stateDirectory,
      layout.configDirectory,
      tmpdir(),
      human.humanId,
    ];
    const excludedFromView = { human: excluded, agent: [...excluded, userPrincipalId] };
    const stopCauses = { human: ['stop_by_agent', 'stop_by_human'], agent: ['stop_by_human'] };
    for (const [view, result] of [
      ['human', humanView],
      ['agent', agentView],
    ] as const) {
      expect(result, view).toMatchObject({ kind: 'normalized-result', output: { view } });
      const text = JSON.stringify(recordOf(result)?.output);
      expect(recordOf(recordOf(result)?.output)?.parts, view).not.toEqual([]);
      expect(recordOf(recordOf(result)?.output)?.parts, view).toContainEqual(
        matching.objectContaining({
          kind: 'capability_family',
          state: 'active',
          cause: 'family_active',
          needsAction: false,
        }),
      );
      expect(text, view).toContain(connectionId);
      expect(recordOf(recordOf(result)?.output)?.parts).toContainEqual(
        matching.objectContaining({ cause: 'actions_awaiting_reconciliation', count: 1 }),
      );
      expect(text.includes('control_changes_waiting')).toBe(view === 'human');
      expect(text.includes('route_set')).toBe(view === 'human');
      for (const value of excludedFromView[view]) {
        expect(text.includes(value), `${view}: ${value}`).toBe(false);
      }
      const parts = recordOf(recordOf(result)?.output)?.parts;
      expect(
        (Array.isArray(parts) ? parts : [])
          .map((part) => recordOf(part) ?? {})
          .filter((part) => part.kind === 'emergency_stop')
          .map((part) => part.cause)
          .toSorted(),
        view,
      ).toEqual(stopCauses[view]);
      expect(
        hostIdentityLocations({
          output: recordOf(result)?.output,
          identity: userInfo().username,
          knownSelfStop: `self:agent:${userPrincipalId}`,
        }),
        `${view}: host identity`,
      ).toEqual([]);
    }
  }, 180_000);
});
