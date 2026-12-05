import { afterEach, describe, expect, it } from 'vitest';
import {
  authenticateHuman,
  cleanupCompositionHarness,
  invokeOperation,
  invokeSecret,
  recordOf,
  temporaryLayout,
  type InProcessDaemon,
} from './composition-harness.js';
import {
  coinbaseConnectorId,
  connectFixture,
  fixtureCoinbase,
  startFixtureDaemon,
  waitFor,
} from './doctor-connection-fixture.js';
import { issueAgent, type Human } from './exchange-lifecycle-flow.js';
import { matching } from '../../../../tests/matchers.js';

afterEach(() => cleanupCompositionHarness());

const venueAndRail = 'coinbase-advanced-trade verification_fixture';

const doctorParts = (result: unknown): readonly Readonly<Record<string, unknown>>[] => {
  expect(result).toMatchObject({ kind: 'normalized-result' });
  const parts = recordOf(recordOf(result)?.output)?.parts;
  if (!Array.isArray(parts)) throw new Error(`doctor.read returned ${JSON.stringify(result)}`);
  return parts.map((part) => recordOf(part) ?? {});
};

const humanDoctor = async (daemon: InProcessDaemon, human: Human, label: string) =>
  doctorParts(
    await invokeOperation(daemon, human.privateKey, human.session, 'doctor.read', {}, label),
  );

const agentDoctor = async (daemon: InProcessDaemon, credentialSecret: string) =>
  doctorParts(await invokeSecret(daemon, credentialSecret, 'doctor.read', {}));

const healthyConnections = async (
  daemon: InProcessDaemon,
  human: Human,
  connectionIds: readonly string[],
) => {
  let attempt = 0;
  await waitFor(async () => {
    attempt += 1;
    const healthy = (await humanDoctor(daemon, human, `doctor-wait-${String(attempt)}`))
      .filter((part) => part.kind === 'connection' && part.cause === 'connection_healthy')
      .map((part) => part.subjectId);
    return connectionIds.every((connectionId) => healthy.includes(connectionId));
  }, 'the fixture connections never became healthy');
};

describe('doctor connection parts on the composed daemon', () => {
  it("shows the human and an agent holding connections:read each fixture connection's health after its first observation, counts an agent's waiting request for the human only, and shows no connection part to an agent without connections:read", async () => {
    const daemon = await startFixtureDaemon({
      layout: temporaryLayout(),
      coinbase: fixtureCoinbase(),
    });
    const human = await authenticateHuman(daemon, 'global');
    const connectionId = await connectFixture({
      daemon,
      human,
      keyName: 'organizations/org-doctor/apiKeys/key-doctor-1',
    });
    await healthyConnections(daemon, human, [connectionId]);
    const reader = await issueAgent(daemon, human, 'doctor-connections-reader', [
      'connections:read',
      'connections:request',
    ]);
    const unscoped = await issueAgent(daemon, human, 'doctor-connections-unscoped', ['audit:read']);
    const requested = await invokeSecret(
      daemon,
      reader.credentialSecret,
      'connections.enrollment-request.create',
      {
        kind: 'new_connection',
        connectorId: coinbaseConnectorId,
        rail: 'verification_fixture',
        idempotencyKey: 'doctor-agent-request-key',
        callerRequestId: 'doctor-agent-request-caller',
      },
      { idempotencyKey: 'doctor-agent-request-key', requestId: 'doctor-agent-request-caller' },
    );
    expect(requested).toMatchObject({ kind: 'normalized-result', output: { kind: 'accepted' } });

    const humanView = await humanDoctor(daemon, human, 'doctor-human-connections');
    const connectionPart = humanView.find((part) => part.kind === 'connection');
    expect(connectionPart).toEqual({
      kind: 'connection',
      subjectId: connectionId,
      subjectLabel: venueAndRail,
      state: 'active',
      cause: 'connection_healthy',
      needsAction: false,
      ageSeconds: matching.any(Number),
    });
    expect(humanView.filter((part) => part.cause === 'connection_requests_waiting')).toEqual([
      {
        kind: 'pending_requests',
        state: 'waiting',
        cause: 'connection_requests_waiting',
        needsAction: false,
        count: 1,
        step: 'Run `stendar connections requests`.',
      },
    ]);

    const agentView = await agentDoctor(daemon, reader.credentialSecret);
    expect(agentView.filter((part) => part.kind === 'connection')).toEqual([
      { ...connectionPart, ageSeconds: matching.any(Number) },
    ]);
    expect(agentView.filter((part) => part.kind === 'pending_requests')).toEqual([]);
    expect(
      (await agentDoctor(daemon, unscoped.credentialSecret)).filter(
        (part) => part.kind === 'connection' || part.kind === 'pending_requests',
      ),
    ).toEqual([]);
  }, 180_000);
});
