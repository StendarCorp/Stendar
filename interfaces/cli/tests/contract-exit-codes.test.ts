import { Writable } from 'node:stream';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  actionCancelContract,
  actionListContract,
  actionReadContract,
  actionRestartHoldReadContract,
} from '@stendar/control/actions/operations';
import {
  auditExportContract,
  auditReadContract,
  auditVerifyContract,
} from '@stendar/control/audit/operations';
import {
  approvalSettingsReadContract,
  cardApprovalCapReadContract,
  cardApprovalCapSetContract,
  emergencyGrantRevokeContract,
  emergencyListContract,
  emergencyResumeContract,
  emergencySelfStopEnableContract,
  emergencyStopContract,
  policyReadContract,
  proposalAssignmentsListContract,
  standingAuthorizationListContract,
} from '@stendar/control/authority/financial-operations';
import {
  messagingChannelDisconnectContract,
  messagingChannelsReadContract,
  relayDeviceRenameContract,
  relayDeviceRevokeContract,
  relayDisableContract,
  relayStatusReadContract,
  messagingDecisionSettingsChangeContract,
  messagingDecisionSettingsReduceContract,
} from '@stendar/control/authority/messaging/operations';
import {
  MessagingChannelIdSchema,
  PairedPhoneNameSchema,
} from '@stendar/control/authority/messaging';
import {
  controlChangeCredentialReceiptContract,
  controlChangeRequestContracts,
  routesHistoryContract,
  routesListContract,
} from '@stendar/control/authority/operations';
import {
  booksBalancesListContract,
  booksOrdersListContract,
} from '@stendar/control/books/operations';
import { identityCredentialRevokeContract } from '@stendar/control/identity/operations';
import {
  connectionListContract,
  connectionReadContract,
  enrollmentRequestListContract,
} from '@stendar/connections/assembly';
import {
  executeCuratedCommand,
  type CuratedCommand,
  type CuratedConnection,
} from '../src/integration/curated.js';
import {
  runMessagingCommand,
  runMessagingReadCommand,
} from '../src/integration/curated-messaging.js';
import {
  runRelayCommand,
  runRelayReadCommand,
  type RelayCommand,
} from '../src/integration/curated-relay.js';
import type { OutcomeContract } from '../src/integration/curated-support.js';
import { decisionSettingsContracts } from '../src/integration/decision-settings.js';
import { runtimeRefusals, repliesOf } from './runtime-refusals.js';
import { checkedClient, unusedClient } from './checked-client.js';
import { connectionHumanView, enrollmentRequestRecord } from './enrollment-answers.js';

const actionId = `act_${'7'.repeat(32)}`;
const channelId = MessagingChannelIdSchema.parse(`mch_${'5'.repeat(32)}`);

const sink = () =>
  new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
  });

const answering = (
  operationId: string,
  answer: unknown,
  before: Readonly<Record<string, unknown>> = {},
): CuratedConnection => ({
  session: { humanId: 'human-1', sessionId: 'session-1', runtimeInstanceId: 'runtime-1' },
  lastRequestId: () => undefined,
  client: unusedClient,
  capabilities: async () => ({ kind: 'capabilities' }),
  beginFreshChallenge: async () => ({
    kind: 'challenge',
    challengeId: 'challenge-1',
    challenge: 'Y2hhbGxlbmdl',
  }),
  decisionSignature: () => 'decision-signature',
  reply: repliesOf(async (invoked) => {
    if (invoked === operationId) return answer;
    throw new Error(`unexpected operation ${invoked}`);
  }),
  sessionProof: () => {
    throw new Error('these commands build no session proof');
  },
  invoke: async (invoked) => {
    if (invoked === operationId) return answer;
    if (Object.hasOwn(before, invoked)) return before[invoked];
    throw new Error(`unexpected operation ${invoked}`);
  },
});

const curated =
  (command: CuratedCommand) =>
  (connection: CuratedConnection): Promise<number> =>
    executeCuratedCommand(command, {
      stdout: sink(),
      stderr: sink(),
      connect: () => connection,
      writeDescriptor: () => undefined,
    });

const relay =
  (command: RelayCommand) =>
  (connection: CuratedConnection): Promise<number> =>
    Effect.runPromise(
      runRelayCommand(command, {
        stdout: sink(),
        stderr: sink(),
        connection,
        interactive: false,
        terminalColumns: undefined,
        now: () => 0,
        readAdmission: () => Effect.die('these commands read no admission'),
        confirmSteps: () => Effect.die('these commands ask no question'),
        expectedPhonePage: { kind: 'none' },
        fetchPageFile: () => Promise.reject(new Error('these commands fetch no page')),
      }),
    );

const restriction = { restrictionId: `emr_${'2'.repeat(32)}`, scopeKey: 'global' };
const setting = { principalKind: 'agent', principalId: 'agent-1', enabled: true, version: 4 };
const mismatch = { reason: 'idempotency-mismatch' };

interface Row {
  readonly facts?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly group: string;
  readonly command: string;
  readonly contract: OutcomeContract;
  readonly before?: Readonly<Record<string, unknown>>;
  readonly unclear?: number;
  readonly run: (connection: CuratedConnection) => Promise<number>;
}

const rows: readonly Row[] = [
  {
    group: 'actions',
    command: 'actions list',
    contract: actionListContract,
    run: curated({ kind: 'actions-list', states: undefined, limit: undefined, cursor: undefined }),
  },
  {
    group: 'actions',
    command: 'actions show',
    contract: actionReadContract,
    run: curated({ kind: 'actions-show', actionId }),
  },
  {
    group: 'actions',
    command: 'actions cancel',
    contract: actionCancelContract,
    run: curated({ kind: 'actions-cancel', actionId }),
  },
  {
    group: 'actions',
    command: 'restart-hold show',
    contract: actionRestartHoldReadContract,
    run: curated({ kind: 'restart-hold-show' }),
  },
  {
    group: 'approval settings',
    command: 'approval-settings show',
    contract: approvalSettingsReadContract,
    run: curated({ kind: 'approval-settings-show' }),
  },
  {
    group: 'approval settings',
    command: 'card-cap show',
    contract: cardApprovalCapReadContract,
    run: curated({ kind: 'card-cap-show' }),
  },
  {
    group: 'approval settings',
    command: 'card-cap set',
    contract: cardApprovalCapSetContract,
    before: {
      [cardApprovalCapReadContract.operationId]: { kind: 'cap', setting: { version: 2 } },
    },
    run: curated({ kind: 'card-cap-set', cap: { kind: 'unbounded' } }),
  },
  {
    group: 'books',
    command: 'books orders',
    contract: booksOrdersListContract,
    run: curated({
      kind: 'books-list',
      operationId: 'books.orders.list',
      limit: undefined,
      cursor: undefined,
    }),
  },
  {
    group: 'books',
    command: 'books balances',
    contract: booksBalancesListContract,
    run: curated({
      kind: 'books-balances',
      connectionId: undefined,
      limit: undefined,
      cursor: undefined,
    }),
  },
  {
    group: 'emergency',
    command: 'emergency list',
    contract: emergencyListContract,
    run: curated({ kind: 'emergency-list' }),
  },
  {
    group: 'emergency',
    command: 'emergency stop',
    contract: emergencyStopContract,
    run: curated({ kind: 'emergency-stop', scope: { kind: 'global' } }),
    unclear: 6,
    facts: {
      stopped: {
        ...restriction,
        cancelledActionIds: [],
        coversUnlistedActions: false,
        replayed: false,
      },
      needs_new_stop: { scopeKey: 'global' },
      nothing_recorded: { scopeKey: 'global' },
      rejected: mismatch,
    },
  },
  {
    group: 'emergency',
    command: 'emergency resume',
    contract: emergencyResumeContract,
    run: curated({ kind: 'emergency-resume', scope: { kind: 'global' } }),
    facts: { resumed: restriction, rejected: mismatch },
  },
  {
    group: 'emergency',
    command: 'emergency revoke-authority',
    contract: emergencyGrantRevokeContract,
    run: curated({
      kind: 'emergency-revoke-authority',
      capability: 'stop',
      scope: { kind: 'global' },
      holderHumanId: undefined,
    }),
    facts: { revoked: { revokedCount: 1 } },
  },
  {
    group: 'emergency',
    command: 'emergency self-stop',
    contract: emergencySelfStopEnableContract,
    run: curated({
      kind: 'emergency-self-stop',
      principalKind: 'agent',
      principalId: 'agent-1',
      enabled: true,
      expectedVersion: 3,
    }),
    facts: { set: { setting }, version_conflict: { setting } },
  },
  {
    group: 'policy',
    command: 'policy show',
    contract: policyReadContract,
    run: curated({ kind: 'policy-show', revision: undefined }),
  },
  {
    group: 'proposals',
    command: 'proposals list',
    contract: proposalAssignmentsListContract,
    run: curated({ kind: 'proposals-list', limit: undefined, cursor: undefined }),
  },
  {
    group: 'standing authorizations',
    command: 'standing-authorizations list',
    contract: standingAuthorizationListContract,
    run: curated({ kind: 'standing-authorizations-list', limit: undefined, cursor: undefined }),
  },
  {
    group: 'credentials',
    command: 'credential revoke',
    contract: identityCredentialRevokeContract,
    run: curated({ kind: 'credential-revoke', credentialId: `ncr_${'a'.repeat(32)}` }),
  },
  {
    group: 'requests',
    command: 'requests list',
    contract: controlChangeRequestContracts.list,
    run: curated({ kind: 'requests-list' }),
  },
  {
    group: 'requests',
    command: 'requests show',
    contract: controlChangeRequestContracts.read,
    run: curated({ kind: 'requests-show', requestId: 'ccr_1' }),
  },
  {
    group: 'requests',
    command: 'requests receipt',
    contract: controlChangeCredentialReceiptContract,
    run: curated({ kind: 'requests-receipt', requestId: 'ccr_1' }),
  },
  {
    group: 'routes',
    command: 'routes list',
    contract: routesListContract,
    run: curated({ kind: 'routes-list' }),
  },
  {
    group: 'routes',
    command: 'routes history',
    contract: routesHistoryContract,
    run: curated({ kind: 'routes-history', selector: 'global' }),
  },
  {
    group: 'audit',
    command: 'audit export',
    contract: auditExportContract,
    run: curated({ kind: 'audit-export', exportDirectory: undefined }),
  },
  {
    group: 'relay',
    command: 'relay status',
    contract: relayStatusReadContract,
    run: (connection) =>
      Effect.runPromise(
        runRelayReadCommand(
          { kind: 'relay-status' },
          {
            stdout: sink(),
            stderr: sink(),
            connection,
            expectedPhonePage: { kind: 'none' },
            fetchPageFile: () => Promise.reject(new Error('relay status fetches no page')),
          },
        ),
      ),
  },
  {
    group: 'relay',
    command: 'relay disable',
    contract: relayDisableContract,
    run: relay({ kind: 'relay-disable' }),
  },
  {
    group: 'relay',
    command: 'relay devices revoke',
    contract: relayDeviceRevokeContract,
    run: relay({ kind: 'relay-devices-revoke', channelId }),
  },
  {
    group: 'relay',
    command: 'relay devices rename',
    contract: relayDeviceRenameContract,
    run: relay({
      kind: 'relay-devices-rename',
      channelId,
      name: PairedPhoneNameSchema.parse('Phone'),
    }),
  },
  {
    group: 'messaging',
    command: 'messaging status',
    contract: messagingChannelsReadContract,
    run: (connection) =>
      Effect.runPromise(
        runMessagingReadCommand(
          { kind: 'messaging-status' },
          { stdout: sink(), stderr: sink(), connection },
        ),
      ),
  },
  {
    group: 'messaging',
    command: 'messaging telegram disconnect',
    contract: messagingChannelDisconnectContract,
    before: {
      [messagingChannelsReadContract.operationId]: {
        kind: 'channels',
        channels: [{ channelKind: 'telegram', state: 'active', channelId, version: 4 }],
      },
    },
    run: (connection) =>
      Effect.runPromise(
        runMessagingCommand(
          { kind: 'messaging-telegram-disconnect' },
          {
            stdout: sink(),
            stderr: sink(),
            connection: {
              ...connection,
              wait: () => Promise.reject(new Error('disconnect waits on nothing')),
            },
            readBotToken: () => Effect.die('disconnect reads no token'),
            confirmSteps: () => Effect.die('disconnect asks no question'),
            interactive: false,
            now: () => 0,
          },
        ),
      ),
  },
];

const declaredKinds = (contract: OutcomeContract) => {
  const declared = contract.resultOutcomes;
  switch (declared.kind) {
    case 'by-result-kind':
      return Object.entries(declared.outcomes).map(([kind, outcome]) => ({
        answer: { kind },
        outcome,
      }));
    case 'by-accepted-flag':
      return [
        { answer: { accepted: true }, outcome: 'succeeded' },
        { answer: { accepted: false }, outcome: 'refused' },
      ];
    case 'always-succeeded':
      return [];
  }
};

const connectionId = `con_${'c'.repeat(32)}`;

const checkedRows = [
  {
    command: 'connections requests',
    contract: enrollmentRequestListContract,
    run: curated({ kind: 'connections-requests', limit: undefined, cursor: undefined }),
    answers: {
      listed: { items: [enrollmentRequestRecord(`cer_${'a'.repeat(32)}`)], nextCursor: null },
      'invalid-request': {},
    },
  },
  {
    command: 'connections list',
    contract: connectionListContract,
    run: curated({ kind: 'connections-list', limit: undefined, cursor: undefined }),
    answers: {
      listed: { view: 'human', items: [connectionHumanView(connectionId, [])], nextCursor: null },
      'invalid-request': {},
    },
  },
  {
    command: 'connections show',
    contract: connectionReadContract,
    run: curated({ kind: 'connections-show', connectionId }),
    answers: {
      visible: { view: 'human', connection: connectionHumanView(connectionId, []) },
      unknown: {},
    },
  },
];

const answeringChecked = (operationId: string, answer: unknown): CuratedConnection => ({
  ...answering(operationId, answer),
  invoke: async () => {
    throw new Error('this command asks only through the checked client');
  },
  client: checkedClient({ answer: () => answer }),
});

const exitFor = (outcome: string): number => (outcome === 'succeeded' ? 0 : 2);

describe('a curated command exits 0 on each kind its operation contract calls succeeded and 2 on each it calls refused', () => {
  for (const row of rows) {
    it(`${row.group}: stendar ${row.command} follows ${row.contract.operationId}`, async () => {
      const declared = declaredKinds(row.contract);
      expect(declared.length).toBeGreaterThan(0);
      for (const { answer, outcome } of declared) {
        const whole = { ...answer, ...('kind' in answer ? row.facts?.[answer.kind] : {}) };
        const exitCode = await row.run(answering(row.contract.operationId, whole, row.before));
        expect({ answer, exitCode }).toEqual({ answer, exitCode: exitFor(outcome) });
      }
    });
  }

  it('an answer whose kind the contract calls refused exits 2 even when it also says accepted', async () => {
    const refusals = rows
      .filter((row) => row.facts === undefined)
      .flatMap((row) =>
        declaredKinds(row.contract)
          .filter(({ outcome }) => outcome === 'refused')
          .map(({ answer }) => ({ row, answer: { ...answer, accepted: true } })),
      );
    expect(refusals.length).toBeGreaterThan(0);
    for (const { row, answer } of refusals) {
      const exitCode = await row.run(answering(row.contract.operationId, answer, row.before));
      expect({ command: row.command, answer, exitCode }).toEqual({
        command: row.command,
        answer,
        exitCode: 2,
      });
    }
  });

  it.each(checkedRows)(
    'stendar $command exits as its contract declares for each kind, and 3 on an answer that breaks the contract',
    async ({ contract, run, answers }) => {
      const declared = declaredKinds(contract).map(({ answer, outcome }) => ({
        kind: 'kind' in answer ? answer.kind : undefined,
        exitCode: exitFor(outcome),
      }));
      const observed = await Promise.all(
        Object.entries(answers).map(async ([kind, fields]) => ({
          kind,
          exitCode: await run(answeringChecked(contract.operationId, { kind, ...fields })),
        })),
      );
      const broken = await Promise.all(
        [
          ...Object.entries(answers).map(([kind, fields]) => ({ kind, ...fields, accepted: true })),
          { detail: 'no kind' },
        ].map((answer) => run(answeringChecked(contract.operationId, answer))),
      );

      expect(observed).toEqual(declared);
      expect(new Set(broken)).toEqual(new Set([3]));
    },
  );

  it('decision settings classify each signed operation with the contract of that same operation', () => {
    const pairs = Object.entries(decisionSettingsContracts).map(([operation, contract]) => ({
      operation,
      contract: contract.operationId,
    }));
    expect(pairs).toEqual(pairs.map(({ operation }) => ({ operation, contract: operation })));
    expect(pairs.map(({ operation }) => operation).toSorted()).toEqual(
      [
        messagingDecisionSettingsChangeContract.operationId,
        messagingDecisionSettingsReduceContract.operationId,
      ].toSorted(),
    );
  });

  it('an answer without the kind or accepted flag its contract classifies by exits 3, and 6 for a stop, which may be in force', async () => {
    const lacking = rows.filter(
      (row) =>
        row.contract.resultOutcomes.kind === 'by-result-kind' ||
        row.contract.resultOutcomes.kind === 'by-accepted-flag',
    );
    expect(lacking.length).toBe(rows.length);
    for (const row of lacking) {
      const exitCode = await row.run(
        answering(row.contract.operationId, { detail: 'no kind or flag' }, row.before),
      );
      expect({ command: row.command, exitCode }).toEqual({
        command: row.command,
        exitCode: row.unclear ?? 3,
      });
    }
  });

  it('each runtime refusal exits 2 on every row, including audit read, whose contract classifies by the accepted flag, except a disclosure failure of a stop, which exits 6', async () => {
    const commands = [
      ...rows,
      {
        group: 'audit',
        command: 'audit read',
        contract: auditReadContract,
        run: curated({ kind: 'audit-read', limit: undefined, cursor: undefined }),
      },
    ];
    for (const row of commands) {
      for (const [refusal, answer] of runtimeRefusals(row.contract.operationId)) {
        const exitCode = await row.run(
          answering(row.contract.operationId, answer, 'before' in row ? row.before : {}),
        );
        expect({ command: row.command, refusal, exitCode }).toEqual({
          command: row.command,
          refusal,
          exitCode: refusal === 'a disclosure failure' && 'unclear' in row ? row.unclear : 2,
        });
      }
    }
  });

  it('audit read exits 3 on an answer without its accepted flag', async () => {
    const exitCode = await curated({ kind: 'audit-read', limit: undefined, cursor: undefined })(
      answering(auditReadContract.operationId, { records: [], nextCursor: null }),
    );
    expect(exitCode).toBe(3);
  });

  it('every command group answers both outcomes somewhere in the table', () => {
    const groups = new Map<string, Set<string>>();
    for (const row of rows) {
      const seen = groups.get(row.group) ?? new Set<string>();
      for (const { outcome } of declaredKinds(row.contract)) seen.add(outcome);
      groups.set(row.group, seen);
    }
    const lacking = [...groups]
      .filter(([, outcomes]) => !outcomes.has('succeeded') || !outcomes.has('refused'))
      .map(([group]) => group);
    expect(lacking).toEqual([]);
  });

  it('audit read follows the accepted flag that audit.read declares', async () => {
    const run = curated({ kind: 'audit-read', limit: undefined, cursor: undefined });
    for (const { answer, outcome } of declaredKinds(auditReadContract)) {
      const exitCode = await run(
        answering(auditReadContract.operationId, { ...answer, records: [], nextCursor: null }),
      );
      expect({ answer, exitCode }).toEqual({ answer, exitCode: exitFor(outcome) });
    }
  });

  it('audit verify follows audit.verify, and a broken chain that the contract calls succeeded still exits 2', async () => {
    const run = curated({ kind: 'audit-verify' });
    const verified = await run(
      answering(auditVerifyContract.operationId, { kind: 'verified', ok: true, checkedRecords: 4 }),
    );
    const unavailable = await run(
      answering(auditVerifyContract.operationId, { kind: 'verification-unavailable' }),
    );
    const broken = await run(
      answering(auditVerifyContract.operationId, {
        kind: 'broken',
        ok: false,
        checkedRecords: 4,
        firstBreak: { kind: 'broken-link', expectedOrdinal: 3, recordOrdinal: 3 },
      }),
    );

    expect(auditVerifyContract.resultOutcomes).toMatchObject({
      outcomes: {
        verified: 'succeeded',
        broken: 'succeeded',
        'verification-unavailable': 'refused',
      },
    });
    expect({ verified, unavailable, broken }).toEqual({ verified: 0, unavailable: 2, broken: 2 });
  });
});
