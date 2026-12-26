import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  agentPrincipalId,
  auditEventTypes,
  authenticateHuman,
  baseVenueConfiguration,
  buyPlanInput,
  createStandingAuthorization,
  delayedResponseVenueConfiguration,
  directoryDigest,
  readStateRecords,
  exchangeAgentScopes,
  invokeOperation,
  invokeSecret,
  issueAgentCredential,
  loginHuman,
  outputOf,
  proposeBuy,
  readVenueRecord,
  recordOf,
  removeTemporaryLayouts,
  runUntilExit,
  startProductionDaemon,
  startVerificationDaemon,
  stopDaemonWithDetails,
  temporaryLayout,
  textField,
  waitForAction,
  wideGrantDocument,
  writeVenueConfiguration,
  type DaemonEndpoints,
  type HumanSession,
  type RunningDaemon,
} from './exchange-lifecycle-harness.ts';
import {
  trustedClockDeadlineMilliseconds,
  waitForTrustedClock,
  type AgentSession,
} from '../../tooling/verify-stendar/src/financial-support.ts';
import { matching } from '../matchers.js';
import { lookAfter, lookUntil } from '@stendar/control/resources/wait';

const testTimeoutMilliseconds = 180_000;
const shutdownBoundMilliseconds = 5_000;
const venueStateFile = 'verification-venue.sqlite';
const grantValidityMilliseconds = 3_600_000;
const venuePollMilliseconds = 100;
const venueWaitMilliseconds = 20_000;
const heldObservationMilliseconds = 3_000;
const cleanupKillMilliseconds = 30_000;

const venueStateFiles = (stateDirectory: string): readonly string[] =>
  readdirSync(stateDirectory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.name === venueStateFile)
    .map((entry) => entry.parentPath);

const submitCorrelations = async (daemon: Pick<RunningDaemon, 'stateDirectory'>) =>
  (await readVenueRecord(daemon)).requests
    .filter((request) => request.kind === 'submit')
    .map((request) => request.correlationId);

const waitForSubmitRequest = async (daemon: RunningDaemon, actionId: string): Promise<void> => {
  const submitted = await lookUntil(
    async () => (await submitCorrelations(daemon)).includes(actionId),
    (seen) => seen,
    { within: venueWaitMilliseconds, pause: venuePollMilliseconds },
  );
  if (!submitted) throw new Error(`the venue never recorded a submit request for ${actionId}`);
};

const readAction = async (input: {
  readonly daemon: DaemonEndpoints;
  readonly secret: string;
  readonly actionId: string;
}) =>
  recordOf(
    outputOf(
      await invokeSecret(input.daemon, input.secret, 'action.read', { actionId: input.actionId }),
    )?.action,
  );

const attemptKinds = (action: Readonly<Record<string, unknown>>) =>
  (Array.isArray(action.attempts) ? action.attempts : []).map((attempt) => recordOf(attempt)?.kind);

const invokeAsHuman = async (input: {
  readonly daemon: DaemonEndpoints;
  readonly human: HumanSession;
  readonly operationId: string;
  readonly operationInput: unknown;
}) =>
  outputOf(
    await invokeOperation(
      input.daemon,
      input.human.privateKey,
      input.human.session,
      input.operationId,
      input.operationInput,
      `${input.operationId}-${randomUUID()}`,
    ),
  );

const agentSession = (daemon: DaemonEndpoints, secret: string): AgentSession => ({
  invoke: async (operationId, input) => {
    const invoked = await invokeSecret(daemon, secret, operationId, input);
    return {
      result: { status: null, stdout: JSON.stringify(invoked), stderr: '' },
      output: invoked.kind === 'normalized-result' ? invoked.output : undefined,
      rejection:
        invoked.kind === 'invocation-rejected'
          ? { kind: 'rejected', code: invoked.code }
          : { kind: 'not-rejected' },
    };
  },
});

const occurrences = (eventTypes: readonly string[], eventType: string): number =>
  eventTypes.filter((candidate) => candidate === eventType).length;

const stopOrKill = async (daemon: RunningDaemon): Promise<void> => {
  const killTimer = setTimeout(() => {
    daemon.child.kill('SIGKILL');
  }, cleanupKillMilliseconds);
  await stopDaemonWithDetails(daemon);
  clearTimeout(killTimer);
};

const cleanShutdown = {
  code: 0,
  signal: null,
  elapsedMilliseconds: matching.any(Number),
};

const expectCleanStop = async (daemon: RunningDaemon): Promise<void> => {
  expect({ exitCode: daemon.child.exitCode, signalCode: daemon.child.signalCode }).toEqual({
    exitCode: null,
    signalCode: null,
  });
  const stopped = await stopDaemonWithDetails(daemon);
  expect(stopped).toEqual(cleanShutdown);
  expect(stopped.elapsedMilliseconds).toBeLessThan(shutdownBoundMilliseconds);
};

describe('built exchange lifecycle entrypoints', () => {
  const startedDaemons: RunningDaemon[] = [];

  afterEach(async () => {
    await Promise.all(startedDaemons.splice(0).map(stopOrKill));
    removeTemporaryLayouts();
  }, testTimeoutMilliseconds);

  it(
    'SIGTERM while the venue holds a response exits cleanly with the attempt durable, the next built launch reconciles it to one outcome, and the restart hold keeps unstarted work held until a human clears it',
    async () => {
      const layout = temporaryLayout();
      const first = await startVerificationDaemon({
        layout,
        venueConfiguration: delayedResponseVenueConfiguration(),
        entry: 'built',
      });
      startedDaemons.push(first);
      const human = await authenticateHuman(first, 'global');
      const secret = await issueAgentCredential({
        daemon: first,
        human,
        scopes: exchangeAgentScopes,
      });
      const principalId = await agentPrincipalId({ daemon: first, secret });
      await createStandingAuthorization({
        daemon: first,
        human,
        document: wideGrantDocument({
          principalId,
          expiresAt: new Date(Date.now() + grantValidityMilliseconds).toISOString(),
        }),
      });

      const actionA = textField(
        (await proposeBuy({ daemon: first, secret, quantity: '10', limitPrice: '1' })).action,
        'id',
      );
      await waitForSubmitRequest(first, actionA);
      const actionB = textField(
        (await proposeBuy({ daemon: first, secret, quantity: '10', limitPrice: '1' })).action,
        'id',
      );
      await invokeAsHuman({
        daemon: first,
        human,
        operationId: 'action.restart-hold.set',
        operationInput: { expectedVersion: 0 },
      });

      const stateBeforeStop = (await readAction({ daemon: first, secret, actionId: actionA }))
        ?.state;
      const submitsBeforeStop = await submitCorrelations(first);
      if (
        stateBeforeStop !== 'executing' ||
        submitsBeforeStop.length !== 1 ||
        submitsBeforeStop[0] !== actionA
      ) {
        throw new Error(
          `the shutdown precondition did not hold: action A was ${String(stateBeforeStop)} and the venue recorded submit requests for ${JSON.stringify(submitsBeforeStop)}, not executing with one submit request for A`,
        );
      }
      await expectCleanStop(first);

      const second = await startVerificationDaemon({
        layout,
        venueConfiguration: first.venueConfiguration,
        entry: 'built',
      });
      startedDaemons.push(second);
      await waitForTrustedClock(agentSession(second, secret), trustedClockDeadlineMilliseconds);
      const humanAgain = await loginHuman(second, human.humanId);

      const reconciled = await waitForAction({
        daemon: second,
        secret,
        actionId: actionA,
        states: ['succeeded'],
      });
      expect(reconciled).toMatchObject({ financialResult: { filledQuantity: '10' } });
      expect(attemptKinds(reconciled)).toEqual(['submission']);
      const heldAction = await lookAfter(heldObservationMilliseconds, () =>
        readAction({ daemon: second, secret, actionId: actionB }),
      );
      expect(heldAction).toMatchObject({
        state: 'scheduled',
        attempts: [],
      });
      expect(await submitCorrelations(second)).toEqual([actionA]);
      expect(
        await invokeAsHuman({
          daemon: second,
          human: humanAgain,
          operationId: 'action.restart-hold.read',
          operationInput: {},
        }),
      ).toMatchObject({ held: true, version: 1 });

      await invokeAsHuman({
        daemon: second,
        human: humanAgain,
        operationId: 'action.restart-hold.clear',
        operationInput: { expectedVersion: 1 },
      });
      await waitForAction({ daemon: second, secret, actionId: actionB, states: ['succeeded'] });
      expect(await submitCorrelations(second)).toEqual([actionA, actionB]);

      const eventTypes = await auditEventTypes({ daemon: second, human: humanAgain });
      expect(occurrences(eventTypes, 'action.restart.classified')).toBe(1);
      expect(occurrences(eventTypes, 'action.outcome.recorded')).toBe(2);
      expect(
        await invokeAsHuman({
          daemon: second,
          human: humanAgain,
          operationId: 'audit.verify',
          operationInput: {},
        }),
      ).toMatchObject({ kind: 'verified' });
      await expectCleanStop(second);
    },
    testTimeoutMilliseconds,
  );

  it(
    'the built production entry never composes the venue even when a valid venue configuration is named in its environment',
    async () => {
      const layout = temporaryLayout();
      const configurationPath = writeVenueConfiguration(layout, baseVenueConfiguration());
      const daemon = await startProductionDaemon({
        layout,
        extraEnv: { STENDAR_VERIFICATION_VENUE_CONFIG: configurationPath },
      });
      startedDaemons.push(daemon);
      const human = await authenticateHuman(daemon, 'global');

      const secret = await issueAgentCredential({ daemon, human, scopes: exchangeAgentScopes });
      expect(
        outputOf(await invokeSecret(daemon, secret, 'exchange.plan', buyPlanInput('10'))),
      ).toMatchObject({ kind: 'blocked', blocker: { code: 'EXECUTION_BINDING_UNKNOWN' } });
      expect(await auditEventTypes({ daemon, human })).not.toContain(
        'lifecycle.execution-binding.assembled',
      );
      await expectCleanStop(daemon);
      expect(venueStateFiles(layout.stateDirectory)).toEqual([]);
    },
    testTimeoutMilliseconds,
  );

  it(
    'the built verification entry refuses an ordinary lineage with LineagePostureMismatch and keeps the stored records and the config directory',
    async () => {
      const layout = temporaryLayout();
      const production = await startProductionDaemon({ layout });
      startedDaemons.push(production);
      await expectCleanStop(production);
      const stateBefore = readStateRecords(layout);
      const configBefore = await directoryDigest(layout.configDirectory);
      const configurationPath = writeVenueConfiguration(layout, baseVenueConfiguration());

      const refused = await runUntilExit({
        command: 'verification',
        layout,
        extraEnv: { STENDAR_VERIFICATION_VENUE_CONFIG: configurationPath },
      });

      expect(refused.code).toBe(1);
      expect(
        refused.stderr.split('\n').some((line) => line.startsWith('LineagePostureMismatch')),
      ).toBe(true);
      expect(readStateRecords(layout)).toEqual(stateBefore);
      expect(await directoryDigest(layout.configDirectory)).toBe(configBefore);
      expect(venueStateFiles(layout.stateDirectory)).toEqual([]);
    },
    testTimeoutMilliseconds,
  );

  it(
    'the production entry refuses a verification lineage with LineagePostureMismatch and keeps the stored records and the config directory',
    async () => {
      const layout = temporaryLayout();
      const verification = await startVerificationDaemon({
        layout,
        venueConfiguration: baseVenueConfiguration(),
        entry: 'built',
      });
      startedDaemons.push(verification);
      await expectCleanStop(verification);
      const stateBefore = readStateRecords(layout);
      const configBefore = await directoryDigest(layout.configDirectory);

      const refused = await runUntilExit({ command: 'production', layout });

      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain('LineagePostureMismatch');
      expect(readStateRecords(layout)).toEqual(stateBefore);
      expect(await directoryDigest(layout.configDirectory)).toBe(configBefore);
    },
    testTimeoutMilliseconds,
  );
});
