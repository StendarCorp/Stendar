import Database from 'better-sqlite3';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Clock, Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ROUTE_REPLACE_OPERATION,
  routeMutationMaterial,
  type RouteMutation,
} from '@stendar/control/authority';
import {
  authenticateHuman,
  beginDecisionChallenge,
  cleanupCompositionHarness,
  invokeOperation,
  invokeSecret,
  recordOf,
  startInProcessDaemon,
  temporaryLayout,
  textField,
  type DaemonEndpoints,
} from './composition-harness.js';
import { startControlledDaemon } from './controlled-daemon.js';
import { issueAgent, type Human } from './exchange-lifecycle-flow.js';

afterEach(() => cleanupCompositionHarness());

const hourMilliseconds = 60 * 60 * 1_000;
const trustedClockLagMilliseconds = 72 * hourMilliseconds;
const hostNeighbourhoodMilliseconds = 6 * hourMilliseconds;

let readingsTaken = 0;

const trustedNow = () => Date.now() - trustedClockLagMilliseconds + (readingsTaken += 1);

const startDaemonBehindHostClock = async () =>
  startInProcessDaemon({
    layout: temporaryLayout(),
    controlledTime: {
      readings: { wallClockNow: trustedNow, monotonicNow: () => performance.now() },
      clock: await Effect.runPromise(Clock.clockWith(Effect.succeed)),
    },
  });

const replaceRoute = async (daemon: DaemonEndpoints, human: Human) => {
  const mutation: RouteMutation = {
    operation: ROUTE_REPLACE_OPERATION,
    selector: { kind: 'control_change_category', category: 'integration_access' },
    expectedRevision: null,
    primaryHumanId: human.humanId,
    fallback: { kind: 'none' },
  };
  const materialVersions = routeMutationMaterial(mutation);
  if (!('digest0' in materialVersions)) throw new Error('expected route material');
  const { challengeId, signature } = await beginDecisionChallenge(
    daemon,
    human,
    { operation: mutation.operation, materialVersions },
    'route-challenge',
  );
  const replaced = await invokeOperation(
    daemon,
    human.privateKey,
    human.session,
    'authority.routes.replace',
    {
      selector: mutation.selector,
      expectedRevision: mutation.expectedRevision,
      primaryHumanId: mutation.primaryHumanId,
      fallback: mutation.fallback,
      challengeId,
      signature,
    },
    'route-replace',
  );
  expect(replaced).toMatchObject({ output: { kind: 'replaced', revision: 1 } });
};

const storedText = (stateDirectory: string) => {
  const reader = new Database(path.join(stateDirectory, 'product.sqlite'), { readonly: true });
  try {
    return reader
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .pluck()
      .all()
      .flatMap((table) =>
        reader
          .prepare(`SELECT * FROM "${String(table)}"`)
          .all()
          .map((row) => ({ source: String(table), text: JSON.stringify(row) })),
      );
  } finally {
    reader.close();
  }
};

const exportedText = (stateDirectory: string) => {
  const directory = path.join(stateDirectory, 'audit-exports');
  return readdirSync(directory).map((name) => ({
    source: name.replace(/[0-9a-f]{16,}/gu, '*'),
    text: readFileSync(path.join(directory, name), 'utf8'),
  }));
};

const timestampPattern =
  /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z|(?<![\w.])\d{13}(?![\w.])/gu;

const readNearHostClock = (entries: readonly { source: string; text: string }[]) =>
  entries.flatMap(({ source, text }) =>
    [...text.matchAll(timestampPattern)]
      .map(([value]) => ({ source, value }))
      .filter(({ value }) => {
        const milliseconds = value.includes('T') ? Date.parse(value) : Number(value);
        return Math.abs(milliseconds - Date.now()) < hostNeighbourhoodMilliseconds;
      }),
  );

const auditTimes = (stateDirectory: string, eventType: string): readonly number[] => {
  const reader = new Database(path.join(stateDirectory, 'product.sqlite'), { readonly: true });
  try {
    return reader
      .prepare('SELECT recorded_at FROM stendar_audit_records WHERE event_type = ?')
      .pluck()
      .all(eventType)
      .map((value) => Date.parse(String(value)));
  } finally {
    reader.close();
  }
};

const storedClockStatus = (stateDirectory: string): unknown => {
  const reader = new Database(path.join(stateDirectory, 'product.sqlite'), { readonly: true });
  try {
    return reader
      .prepare('SELECT status FROM stendar_lifecycle_trusted_time_checkpoints')
      .pluck()
      .get();
  } finally {
    reader.close();
  }
};

const stopItself = async (daemon: DaemonEndpoints, credentialSecret: string) => {
  const self = recordOf(await invokeSecret(daemon, credentialSecret, 'identity.self.read', {}));
  const principalId = textField(recordOf(recordOf(self?.output)?.principal), 'principalId');
  const stopped = await invokeSecret(
    daemon,
    credentialSecret,
    'authority.emergency.stop',
    {
      idempotencyKey: 'idem-uncertain-stop',
      callerRequestId: 'uncertain-stop',
      scope: { kind: 'self', principalKind: 'agent', principalId },
    },
    { idempotencyKey: 'idem-uncertain-stop', requestId: 'uncertain-stop' },
  );
  expect(stopped).toMatchObject({ output: { kind: 'stopped' } });
};

describe('recorded time in the composed daemon', () => {
  it('records an emergency stop at its own time while the clock stays uncertain', async () => {
    const { daemon, readings, shiftWallClock, runTick, advanceWithoutTicks } =
      await startControlledDaemon();
    const human = await authenticateHuman(daemon, 'global');
    const agent = await issueAgent(daemon, human, 'uncertain-stop', ['audit:read']);
    shiftWallClock(5_000);
    await runTick();
    const uncertainSince = readings().wallClockMilliseconds;
    advanceWithoutTicks(30_000);

    await stopItself(daemon, agent.credentialSecret);

    expect(storedClockStatus(daemon.stateDirectory)).toBe('clock_uncertain');
    expect(
      auditTimes(daemon.stateDirectory, 'authority.emergency.stopped').map(
        (time) => time - uncertainSince,
      ),
    ).toEqual([30_000]);
  }, 120_000);

  it('records every part of a route change at the instant of the change', async () => {
    const { daemon, readings, advanceWithoutTicks } = await startControlledDaemon();
    const human = await authenticateHuman(daemon);
    advanceWithoutTicks(3_000);

    await replaceRoute(daemon, human);

    const { wallClockMilliseconds } = readings();
    expect(auditTimes(daemon.stateDirectory, ROUTE_REPLACE_OPERATION)).toEqual([
      wallClockMilliseconds,
      wallClockMilliseconds,
    ]);
  }, 120_000);

  it('writes the trusted clock into every record while the host clock runs three days ahead', async () => {
    const startedAt = trustedNow();
    const daemon = await startDaemonBehindHostClock();
    const human = await authenticateHuman(daemon);
    await replaceRoute(daemon, human);
    const agent = await issueAgent(daemon, human, 'recorded-time', ['audit:read']);
    const revoked = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'identity.credential.revoke',
      { credentialId: agent.credentialId },
      'revoke',
    );
    expect(revoked).toMatchObject({ output: { kind: 'revoked' } });
    const exported = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'audit.export',
      {},
      'export',
    );
    expect(recordOf(exported)?.output).toMatchObject({ kind: 'exported' });
    const finishedAt = trustedNow();
    const routeTimes = auditTimes(daemon.stateDirectory, ROUTE_REPLACE_OPERATION);
    expect.soft(routeTimes).toHaveLength(2);
    expect.soft(new Set(routeTimes).size).toBe(1);

    const recordedWhileRunning = [
      ROUTE_REPLACE_OPERATION,
      'authority.issuance-secret.revealed',
      'identity.credential.revoked',
    ].map((eventType) => ({
      eventType,
      onTrustedClock: auditTimes(daemon.stateDirectory, eventType).map(
        (time) => time >= startedAt && time <= finishedAt,
      ),
    }));
    expect.soft(recordedWhileRunning).toEqual([
      { eventType: ROUTE_REPLACE_OPERATION, onTrustedClock: [true, true] },
      { eventType: 'authority.issuance-secret.revealed', onTrustedClock: [true] },
      { eventType: 'identity.credential.revoked', onTrustedClock: [true] },
    ]);
    expect(
      readNearHostClock([
        ...storedText(daemon.stateDirectory),
        ...exportedText(daemon.stateDirectory),
      ]),
    ).toEqual([]);
  }, 120_000);
});
