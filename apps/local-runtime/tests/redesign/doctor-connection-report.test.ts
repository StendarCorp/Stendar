import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { MESSAGING_DECISION_MODE_FLAGS } from '@stendar/control/authority/messaging';
import { renderDoctorPart, type DoctorCauseRow, type DoctorPart } from '@stendar/control/doctor';
import {
  doctorHostRows,
  writeDoctorReport,
} from '../../../../interfaces/cli/src/integration/index.ts';
import { makeDoctorPartSources } from '../../src/composition/daemon.js';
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
const oneYearInSeconds = 31_536_000;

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

const asDoctorPart = (part: Readonly<Record<string, unknown>>): DoctorPart => {
  const { kind, state, cause, needsAction, subjectId, subjectLabel, count, ageSeconds, step } =
    part;
  if (typeof kind !== 'string' || typeof state !== 'string' || typeof cause !== 'string') {
    throw new TypeError(`not a doctor part ${JSON.stringify(part)}`);
  }
  if (typeof needsAction !== 'boolean') throw new TypeError('needsAction is not a boolean');
  return {
    kind,
    state,
    cause,
    needsAction,
    ...(typeof subjectId === 'string' ? { subjectId } : {}),
    ...(typeof subjectLabel === 'string' ? { subjectLabel } : {}),
    ...(typeof count === 'number' ? { count } : {}),
    ...(typeof ageSeconds === 'number' ? { ageSeconds } : {}),
    ...(typeof step === 'string' ? { step } : {}),
  };
};

const unread = (owner: string) => () => Effect.die(new Error(`${owner} is not read here`));

const registeredMessagingRows: readonly DoctorCauseRow[] = makeDoctorPartSources({
  systemInstall: false,
  readHumanCredentials: async () => [],
  clock: {
    monotonicEpoch: unread('clock'),
    monotonicNow: unread('clock'),
    wallClockNow: unread('clock'),
    readCheckpoint: unread('clock'),
    writeCheckpoint: unread('clock'),
  },
  readEnrollmentState: unread('enrollment'),
  activations: [],
  readCurrentConnections: unread('connections'),
  countWaitingConnectionRequests: unread('connection requests'),
  readMessagingChannels: unread('messaging'),
  readRelayStatus: unread('relay'),
})
  .flatMap((source) => source.rows)
  .filter((row) => row.partKind === 'messaging_channel');

const heaviestMessagingPart = (): DoctorPart => {
  const candidates = registeredMessagingRows.flatMap((row) =>
    Object.values(MESSAGING_DECISION_MODE_FLAGS).map((flag) =>
      renderDoctorPart(
        row,
        {
          cause: row.cause,
          state: 'active',
          subjectLabel: `telegram ${flag}`,
          ageSeconds: oneYearInSeconds,
        },
        'human',
      ),
    ),
  );
  const [heaviest] = candidates.toSorted(
    (left, right) => JSON.stringify(right).length - JSON.stringify(left).length,
  );
  if (heaviest === undefined) throw new Error('no messaging row is registered');
  return heaviest;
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

  it('keeps the one-line doctor report under 4,000 characters with five connections, the heaviest messaging part, and the healthy host parts of a same-user WSL host or a system service', async () => {
    const daemon = await startFixtureDaemon({
      layout: temporaryLayout(),
      coinbase: fixtureCoinbase(),
    });
    const human = await authenticateHuman(daemon, 'global');
    const connectionIds: string[] = [];
    for (const index of [1, 2, 3, 4, 5]) {
      connectionIds.push(
        await connectFixture({
          daemon,
          human,
          keyName: `organizations/org-doctor/apiKeys/key-doctor-${String(index)}`,
        }),
      );
    }
    await healthyConnections(daemon, human, connectionIds);
    const daemonParts = (await humanDoctor(daemon, human, 'doctor-five-connections')).map(
      asDoctorPart,
    );
    expect(daemonParts.filter((part) => part.kind === 'connection')).toHaveLength(5);
    const healthyHostRows = new Map<string, DoctorCauseRow>();
    for (const row of doctorHostRows) {
      if (row.step === null && !row.needsAction && !healthyHostRows.has(row.partKind)) {
        healthyHostRows.set(row.partKind, row);
      }
    }
    const hosts = [
      { name: 'same-user on WSL', without: new Set(['service', 'unlock']) },
      {
        name: 'system service',
        without: new Set(['run_state', 'wsl_distribution', 'wsl_user', 'wsl_keep_alive']),
      },
    ];
    const lengths = hosts.map((host) => {
      const hostParts = [...healthyHostRows.values()]
        .filter((row) => !host.without.has(row.partKind))
        .map((row) =>
          renderDoctorPart(
            row,
            { cause: row.cause, state: 'reported', subjectLabel: 'Ubuntu-24.04' },
            'human',
          ),
        );
      let stdout = '';
      let stderr = '';

      writeDoctorReport({
        runtime: {
          stdout: {
            write: (text: string) => {
              stdout += text;
              return true;
            },
          },
          stderr: {
            write: (text: string) => {
              stderr += text;
              return true;
            },
          },
          setExitCode: () => undefined,
        },
        parts: [...hostParts, ...daemonParts, heaviestMessagingPart()],
        daemonPartsRead: true,
      });
      return {
        host: host.name,
        fits: stdout.trimEnd().length < 4_000,
        warned: stderr.includes('longer than 4,000 characters'),
      };
    });

    expect(lengths).toEqual(hosts.map((host) => ({ host: host.name, fits: true, warned: false })));
  }, 180_000);
});
