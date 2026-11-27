import { afterEach, describe, expect, it } from 'vitest';
import {
  authenticateHuman,
  baseVenueConfiguration,
  exchangeAgentScopes,
  invokeSecret,
  issueAgentCredential,
  outputOf,
  planBuy,
  readVenueRecord,
  recordOf,
  recoverAsAgent,
  removeTemporaryLayouts,
  startVerificationDaemon,
  stopDaemon,
  temporaryLayout,
  textField,
  type VerificationDaemon,
} from './exchange-lifecycle-harness.ts';

const testTimeoutMilliseconds = 180_000;

const recoveredRecord = (recovered: unknown) => {
  const result = recordOf(recovered);
  const record = recordOf(result?.record);
  const version = recordOf(result?.version)?.value;
  if (result?.kind !== 'record-recovered' || typeof version !== 'number') {
    throw new Error(`expected a recovered record ${JSON.stringify(recovered)}`);
  }
  return { recordType: record?.recordType, recordId: record?.recordId, version };
};

describe('the verification daemon recovers lost client responses by idempotency key', () => {
  const startedDaemons: VerificationDaemon[] = [];

  afterEach(async () => {
    await Promise.all(startedDaemons.splice(0).map((daemon) => stopDaemon(daemon)));
    removeTemporaryLayouts();
  }, testTimeoutMilliseconds);

  it(
    'recovery and replay by key return the same action and version after a lost proposal response and a lost cancellation response',
    async () => {
      const daemon = await startVerificationDaemon({
        layout: temporaryLayout(),
        venueConfiguration: baseVenueConfiguration(),
      });
      startedDaemons.push(daemon);
      const human = await authenticateHuman(daemon, 'global');
      const secret = await issueAgentCredential({ daemon, human, scopes: exchangeAgentScopes });
      const planned = await planBuy({ daemon, secret, quantity: '10', limitPrice: '1' });
      const proposal = {
        idempotencyKey: 'propose-lost-response',
        callerRequestId: 'caller-propose-lost-response',
        planId: textField(planned, 'planId'),
        planDigest: textField(planned, 'planDigest'),
      };
      const propose = () =>
        invokeSecret(daemon, secret, 'action.propose', proposal, {
          idempotencyKey: proposal.idempotencyKey,
          requestId: proposal.callerRequestId,
        });
      await propose();

      const proposalRecovery = recoveredRecord(
        await recoverAsAgent({
          daemon,
          secret,
          operationId: 'action.propose',
          idempotencyKey: proposal.idempotencyKey,
        }),
      );
      expect(proposalRecovery.recordType).toBe('action');
      const actionId = String(proposalRecovery.recordId);
      const version = proposalRecovery.version;
      expect(outputOf(await propose())).toMatchObject({
        kind: 'accepted',
        action: { id: actionId, version },
        replayed: true,
      });

      const cancellation = {
        idempotencyKey: 'cancel-lost-response',
        callerRequestId: 'caller-cancel-lost-response',
        actionId,
      };
      const cancel = () =>
        invokeSecret(daemon, secret, 'action.cancel', cancellation, {
          idempotencyKey: cancellation.idempotencyKey,
          requestId: cancellation.callerRequestId,
        });
      await cancel();

      const cancellationRecovery = recoveredRecord(
        await recoverAsAgent({
          daemon,
          secret,
          operationId: 'action.cancel',
          idempotencyKey: cancellation.idempotencyKey,
        }),
      );
      expect(cancellationRecovery).toMatchObject({ recordType: 'action', recordId: actionId });
      expect(cancellationRecovery.version).toBeGreaterThan(version);
      expect(outputOf(await cancel())).toMatchObject({
        replayed: true,
        request: { state: 'stopped_before_attempt' },
        action: { id: actionId, version: cancellationRecovery.version },
      });
      expect(
        outputOf(await invokeSecret(daemon, secret, 'action.read', { actionId })),
      ).toMatchObject({ action: { id: actionId, state: 'cancelled' } });
      const listed = outputOf(await invokeSecret(daemon, secret, 'action.list', {}));
      expect(
        (Array.isArray(listed?.actions) ? listed.actions : []).map(
          (action) => recordOf(action)?.id,
        ),
      ).toEqual([actionId]);
      expect(
        (await readVenueRecord(daemon)).requests.filter((request) => request.kind === 'submit'),
      ).toEqual([]);
    },
    testTimeoutMilliseconds,
  );
});
