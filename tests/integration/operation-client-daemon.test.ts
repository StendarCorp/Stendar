import type { ClientProtocolCredential } from '@stendar/client-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  openOperationClient,
  type OperationClient,
  type SignedMessage,
} from '../../harness/operation-client/src/index.ts';
import { operations } from '../../harness/operation-client/src/operations/index.ts';
import { matching } from '../matchers.js';
import {
  agentPrincipalId,
  authenticateHuman,
  credentialFor,
  exchangeAgentScopes,
  issueAgentCredential,
  proofFor,
  removeTemporaryLayouts,
  startOrdinaryDaemon,
  stopDaemon,
  temporaryLayout,
  type RunningDaemon,
} from './exchange-lifecycle-harness.ts';

const testTimeoutMilliseconds = 180_000;

describe('integration: the operation client talks to a real daemon', () => {
  const started: RunningDaemon[] = [];

  afterEach(async () => {
    await Promise.all(started.splice(0).map((daemon) => stopDaemon(daemon)));
    removeTemporaryLayouts();
  }, testTimeoutMilliseconds);

  const clientOf = (
    daemon: RunningDaemon,
    credentialOf: (message: SignedMessage) => ClientProtocolCredential | undefined,
  ): OperationClient =>
    openOperationClient({
      socketPath: daemon.runtimeSocket,
      trustRecordPath: daemon.trustRecordPath,
      credentialFor: credentialOf,
    });

  it(
    'signs each request, reads what it changed, sends a change once and stops everything',
    async () => {
      const daemon = await startOrdinaryDaemon({ layout: temporaryLayout() });
      started.push(daemon);
      const session = await authenticateHuman(daemon, 'global');
      const client = clientOf(daemon, ({ body, requestId }) =>
        credentialFor(
          proofFor({ ...session, payload: Buffer.from(JSON.stringify(body)), requestId }),
        ),
      );
      const secret = await issueAgentCredential({
        daemon,
        human: session,
        scopes: exchangeAgentScopes,
      });
      const principalId = await agentPrincipalId({ daemon, secret });
      const agent = clientOf(daemon, () => ({ kind: 'non-human-credential', secret }));
      const proposal = {
        kind: 'issue_credential',
        principalKind: 'agent',
        displayName: 'an agent',
        scopes: ['books:read'],
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      } as const;

      const created = await client.change(operations.controlChanges.create, { proposal });
      const repeated = await client.change(operations.controlChanges.create, { proposal });
      const listed = await client.read(operations.controlChanges.list, {});
      const stopped = await agent.change(operations.emergency.stop, {
        scope: { kind: 'self', principalKind: 'agent', principalId },
      });
      const unsigned = await clientOf(daemon, () => undefined).read(
        operations.controlChanges.list,
        {},
      );

      expect([created.kind, listed.kind, stopped.kind, unsigned.kind]).toEqual([
        'succeeded',
        'succeeded',
        'succeeded',
        'not-sent',
      ]);
      expect(repeated).toEqual(created);
      expect(listed.kind === 'succeeded' && listed.answer.output).toMatchObject({
        kind: 'listed',
        requests: matching.arrayContaining([
          matching.objectContaining({
            proposal: matching.objectContaining({ displayName: 'an agent' }),
          }),
        ]),
      });
    },
    testTimeoutMilliseconds,
  );
});
